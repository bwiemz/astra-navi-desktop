/**
 * Her own voice, heard back through the PC mic, is dropped before any routing. The listener says
 * when his speech began; the voice controller asks `SelfEcho` whether those words repeat what she
 * was audibly saying, and if so treats them as not for her. A dropped echo sends no `heard` event,
 * so every drop case waits on the `[voice] self-echo:` log line, which is written in the same
 * synchronous run as the drop itself. Routed cases wait on `heard`, as the 8B-2 rig does.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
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
import type { VoiceEvent } from "../src/shared/ipc.ts";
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
const SET_PASTA = "set a 10 minute timer for pasta";
const ANSWER = "Timer set for 10 minutes.";
const ECHO_LOG = "[voice] self-echo: dropped 5 words";

type Heard = Extract<VoiceEvent, { type: "heard" }>;
type AudioEvent = Extract<VoiceEvent, { type: "audio" }>;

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
    onSpeechStart: () => void;
    onEndedWithoutWords: () => void;
  };
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-self-echo-voice-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  return dir;
}

interface EchoVoice {
  controller: ReturnType<typeof createVoiceController>;
  selfEcho: SelfEcho;
  /** Every voice event sent to the window, in order. */
  events: VoiceEvent[];
  fastResults: FastVoiceCommandResult[];
  /** Moves the stepped clock to `BASE + ms`. */
  at(ms: number): void;
  /** The stepped clock's current epoch ms. */
  clockMs(): number;
  /** Her line as the renderer reports it: sent, then acked as playing from `fromMs`. */
  herLine(chunkId: number, text: string, fromMs: number, durationMs: number): void;
  /**
   * Says words that began at `startMs` and ended at `endMs` (offsets from BASE, no stamp when
   * `startMs` is undefined). Resolves with the next `heard` event: a routed route ends with one.
   */
  say(words: string, startMs: number | undefined, endMs: number): Promise<Heard>;
  /** Says words as `say` does, and resolves once the self-echo drop is logged. */
  sayAndWaitForDrop(words: string, startMs: number, endMs: number): Promise<void>;
  /** The `n`th (from 1) `audio` event with a chunk id, once it is sent. */
  audio(n: number): Promise<AudioEvent>;
  /** Everything logged with `console.log`, as one line per call. */
  logged(): string[];
  listener: ListenerInternal;
}

async function echoVoice(
  deps: Partial<VoiceControllerDeps> = {},
  options: { speak?: "never" | "always"; needsName?: boolean } = {},
): Promise<EchoVoice> {
  const dir = await tempDir();
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  await config.update({
    handsOff: false,
    voice: {
      ...config.value.voice,
      needsName: options.needsName ?? false,
      alwaysListening: false,
      speak: options.speak ?? "never",
    },
  });
  let clock = BASE;
  const selfEcho = new SelfEcho({ now: () => clock });
  const events: VoiceEvent[] = [];
  const fastResults: FastVoiceCommandResult[] = [];
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  let dropped: (() => void) | null = null;
  log.mockImplementation((...args: unknown[]) => {
    if (String(args[0]).startsWith("[voice] self-echo:")) dropped?.();
  });
  let heardNext: ((heard: Heard) => void) | null = null;
  const audios: AudioEvent[] = [];
  const audioWaiters: { n: number; resolve: (audio: AudioEvent) => void }[] = [];
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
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
        for (const waiter of audioWaiters.filter((w) => w.n <= audios.length)) {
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
    brain: () => null,
    ...deps,
  });
  cleanups.push(() => controller.dispose());
  await controller.createVoice();
  const listener = controller.listener() as unknown as ListenerInternal;
  listener.warm = async () => undefined;
  controller.setListening(true);
  expect(controller.listening()).toBe(true);
  const utter = (words: string, startMs: number | undefined, endMs: number): void => {
    clock = BASE + endMs;
    listener.options.onUtterance(words, 120, null, STATS, {
      ...(startMs !== undefined ? { speechStartAt: BASE + startMs } : {}),
      speechEndAt: BASE + endMs,
    });
  };
  return {
    controller,
    selfEcho,
    events,
    fastResults,
    listener,
    at: (ms) => {
      clock = BASE + ms;
    },
    clockMs: () => clock,
    herLine: (chunkId, text, fromMs, durationMs) => {
      selfEcho.noteSent(chunkId, text, durationMs);
      selfEcho.ack({ chunkId, text, startedAtMs: BASE + fromMs, durationMs });
    },
    say: (words, startMs, endMs) => {
      const heard = new Promise<Heard>((resolve) => {
        heardNext = resolve;
      });
      utter(words, startMs, endMs);
      return heard;
    },
    sayAndWaitForDrop: (words, startMs, endMs) => {
      const done = new Promise<void>((resolve) => {
        dropped = resolve;
      });
      utter(words, startMs, endMs);
      return done;
    },
    audio: (n) =>
      new Promise<AudioEvent>((resolve) => {
        const have = audios[n - 1];
        if (have) resolve(have);
        else audioWaiters.push({ n, resolve });
      }),
    logged: () => log.mock.calls.map((call) => call.map(String).join(" ")),
  };
}

interface EmbeddedEcho extends EchoVoice {
  timers: FastVoiceTimerManager;
  followUps: FastFollowUps;
  /** What his words handed the brain, in order. */
  brainCalls: string[];
}

/** She runs in this process: the voice is given her daemon's timers and fast memory. */
async function embeddedEcho(
  extra: Partial<VoiceControllerDeps> = {},
  options: { needsName?: boolean } = {},
): Promise<EmbeddedEcho> {
  const dir = await tempDir();
  const timers = new FastVoiceTimerManager({ file: join(dir, "voice-timers.json") });
  cleanups.push(async () => {
    timers.stop();
    await timers.flush();
  });
  const followUps = new FastFollowUps();
  const brainCalls: string[] = [];
  const brain = {
    send: (text: string) => {
      brainCalls.push(text);
    },
    isDryRunMode: () => false,
    interrupt: () => undefined,
    standingPolicy: () => ({ workspace: dir, handsOff: false }),
  } as unknown as Brain;
  const voice = await echoVoice(
    {
      brain: () => brain,
      fastVoiceTimers: () => timers,
      fastFollowUps: () => followUps,
      ...extra,
    },
    options,
  );
  return { ...voice, timers, followUps, brainCalls };
}

const durations = (timers: FastVoiceTimerManager): number[] =>
  timers.listActive().map((timer) => timer.durationMs);

async function setPasta(v: EmbeddedEcho): Promise<void> {
  expect(await v.say(SET_PASTA, undefined, 100)).toEqual({
    type: "heard",
    text: SET_PASTA,
    noReply: true,
  });
  expect(durations(v.timers)).toEqual([10 * MINUTE]);
}

describe("her echo is dropped before routing", () => {
  it(
    "an echo goes nowhere",
    async () => {
      const v = await embeddedEcho();
      v.herLine(1, ANSWER, 0, 1600);
      const heardBefore = v.events.filter((e) => e.type === "heard").length;

      await v.sayAndWaitForDrop(ANSWER, 900, 1700);

      expect(v.brainCalls).toEqual([]);
      expect(v.fastResults).toEqual([]);
      expect(v.timers.listActive()).toEqual([]);
      expect(v.events.filter((e) => e.type === "heard")).toHaveLength(heardBefore);
      expect(v.logged()).toContain(ECHO_LOG);
      // The always-on line carries a count, never her words.
      expect(v.logged().filter((line) => /timer|minutes/i.test(line))).toEqual([]);
    },
    testLimit(20_000),
  );

  it(
    "paused speech resumes and a hold is released not-for-her",
    async () => {
      const releaseHold = vi.fn();
      const v = await echoVoice(
        { holdBrain: async () => "held", releaseHold },
        { speak: "always" },
      );
      const speaker = v.controller.speaker();
      if (!speaker) throw new Error("expected a speaker");
      speaker.say("The first sentence is playing now. The second sentence waits for him.");
      const chunk = await v.audio(1);
      v.at(0);
      v.controller.ackPlaybackStart({
        chunkId: chunk.chunkId,
        startedAtMs: BASE,
        durationMs: 600,
        phase: "started",
      });
      // He starts talking over her once she has said it: she is paused and her work is held.
      v.at(700);
      v.controller.setSpeakerPlaying(true);
      v.listener.options.onSpeechStart();
      expect(speaker.paused).toBe(true);
      expect(releaseHold).not.toHaveBeenCalled();

      await v.sayAndWaitForDrop(chunk.text ?? "", 700, 1400);

      expect(releaseHold).toHaveBeenCalledWith("not-for-her");
      expect(speaker.paused).toBe(false);
    },
    testLimit(20_000),
  );

  it(
    "attached: an echo sends nothing to the daemon",
    async () => {
      const onSpokenSend = vi.fn();
      const v = await echoVoice({ isAttachedToDaemon: () => true, onSpokenSend });
      v.herLine(1, ANSWER, 0, 1600);

      await v.sayAndWaitForDrop(ANSWER, 900, 1700);

      expect(onSpokenSend).not.toHaveBeenCalled();
    },
    testLimit(20_000),
  );

  it(
    "her echoed question leaves the open question open",
    async () => {
      const v = await embeddedEcho();
      v.timers.setTimer(10 * MINUTE, "pasta");
      v.timers.setTimer(20 * MINUTE, "tea");
      expect(await v.say("cancel the timer", undefined, 100)).toMatchObject({ noReply: true });
      expect(v.followUps.question()).not.toBeNull();
      const question = "2 timers are running: pasta and tea. Which one do you mean?";
      v.herLine(1, question, 200, 4000);

      await v.sayAndWaitForDrop(question, 300, 4300);

      expect(v.followUps.question()).not.toBeNull();
      expect(v.timers.listActive()).toHaveLength(2);

      // After she stopped, his own answer is routed and answers it.
      await v.say("the second one", 4600, 5200);
      expect(v.timers.listActive().map((timer) => timer.label)).toEqual(["pasta"]);
    },
    testLimit(20_000),
  );

  it(
    "an echoed edit marker changes no timer",
    async () => {
      const v = await embeddedEcho();
      await setPasta(v);
      const edit = "Actually, 15 minutes is plenty.";
      v.herLine(1, edit, 1000, 2000);

      await v.sayAndWaitForDrop(edit, 1500, 2600);

      expect(durations(v.timers)).toEqual([10 * MINUTE]);
      expect(v.brainCalls).toEqual([]);
    },
    testLimit(20_000),
  );

  it(
    "his answer after she stops is routed as today",
    async () => {
      const v = await embeddedEcho();
      v.herLine(1, ANSWER, 0, 1600);
      const words = "pasta with 10 minutes left";

      expect(await v.say(words, 2000, 3000)).toEqual({ type: "heard", text: words });

      expect(v.brainCalls).toEqual([words]);
      expect(v.logged().filter((line) => line.startsWith("[voice] self-echo:"))).toEqual([]);
    },
    testLimit(20_000),
  );

  it(
    "stop said over her still stops her",
    async () => {
      const v = await embeddedEcho();
      v.herLine(1, "Stop, stop, stop that now.", 0, 3000);

      expect(await v.say("stop", 1000, 1300)).toEqual({
        type: "heard",
        text: "stop",
        noReply: true,
      });

      expect(v.fastResults.at(-1)).toMatchObject({ matched: true });
      expect(v.logged().filter((line) => line.startsWith("[voice] self-echo:"))).toEqual([]);
    },
    testLimit(20_000),
  );

  it(
    "no speechStartAt, no check",
    async () => {
      const v = await embeddedEcho();
      v.herLine(1, ANSWER, 0, 1600);

      expect(await v.say(ANSWER, undefined, 1700)).toEqual({
        type: "heard",
        text: ANSWER,
        noReply: true,
      });

      // Her words, said as his own and given no start: routed as today (here, a timer).
      expect(v.timers.listActive()).toHaveLength(1);
    },
    testLimit(20_000),
  );

  it(
    "her name in an echo wakes nothing",
    async () => {
      const showInactive = vi.fn();
      const window = { isVisible: () => false, showInactive } as unknown as BrowserWindow;
      const v = await embeddedEcho({ mainWindow: () => window }, { needsName: true });
      const line = "Astra here, timer set for 10 minutes.";
      v.herLine(1, line, 0, 2000);

      await v.sayAndWaitForDrop(line, 900, 1900);

      expect(showInactive).not.toHaveBeenCalled();
      expect(v.brainCalls).toEqual([]);
      expect(v.timers.listActive()).toEqual([]);
    },
    testLimit(20_000),
  );

  it(
    "an echo is never breakage",
    async () => {
      // Self-repair (#109) hears of breakage through onRepairHint (G18: it lands first, so assert it).
      const onRepairHint = vi.fn();
      const v = await embeddedEcho({ onRepairHint });
      v.herLine(1, ANSWER, 0, 1600);

      await v.sayAndWaitForDrop(ANSWER, 900, 1700);

      expect(v.events.filter((e) => e.type === "error")).toEqual([]);
      expect(onRepairHint).not.toHaveBeenCalled();
    },
    testLimit(20_000),
  );
});

describe("a spoken line reaches the history end to end", () => {
  it(
    "is matched after its ack, and a drain between two sentences keeps the second matchable",
    async () => {
      const v = await echoVoice({}, { speak: "always" });
      const speaker = v.controller.speaker();
      if (!speaker) throw new Error("expected a speaker");

      // Her reply as the speaker sends it: two sentences, each its own chunk.
      speaker.say("The first sentence is playing now. The second sentence waits for him.");
      const first = await v.audio(1);
      const second = await v.audio(2);
      expect(first.chunkId).not.toBe(second.chunkId);
      v.at(1000);

      // Acked as started: the echo from 900 ms after its start is dropped.
      v.controller.ackPlaybackStart({
        chunkId: first.chunkId,
        startedAtMs: BASE,
        durationMs: 1600,
        phase: "started",
      });
      await v.sayAndWaitForDrop(first.text ?? "", 900, 1700);

      // A drain between two sentences keeps the second, acked after it, matchable.
      v.controller.setSpeakerPlaying(false);
      v.controller.ackPlaybackStart({
        chunkId: second.chunkId,
        startedAtMs: BASE + 1700,
        durationMs: 1600,
        phase: "scheduled",
      });
      await v.sayAndWaitForDrop(second.text ?? "", 2600, 3200);
    },
    testLimit(20_000),
  );

  it(
    "a resumed chunk is matchable once acked",
    async () => {
      // The Speaker reads Date.now() for the pause; pin it to the stepped clock so the outcome
      // does not depend on the real date.
      const v = await echoVoice(
        {
          createBackendOverride: () => ({
            label: "mock-voice",
            supports: () => true,
            warm: async () => undefined,
            synthesize: async () => ({ samples: new Float32Array(240_000), sampleRate: 24_000 }),
            rest: async () => undefined,
            dispose: async () => undefined,
          }),
        },
        { speak: "always" },
      );
      const pinned = vi.spyOn(Date, "now").mockImplementation(() => v.clockMs());
      try {
        const speaker = v.controller.speaker();
        if (!speaker) throw new Error("expected a speaker");
        speaker.say("The first sentence is playing now. The second sentence waits for him.");
        const first = await v.audio(1);
        v.at(0);
        v.controller.ackPlaybackStart({
          chunkId: first.chunkId,
          startedAtMs: BASE,
          durationMs: 600,
          phase: "started",
        });
        // The first sentence started at 0 and ended at 600: it had played in full when he cut in
        // at 700, so the pause keeps only the second sentence.
        v.at(700);

        // He talks over her: paused, then his cough ends without words and she picks up again.
        v.controller.setSpeakerPlaying(true);
        v.listener.options.onSpeechStart();
        expect(speaker.paused).toBe(true);
        const seen = v.events.filter((e) => e.type === "audio" && e.chunkId !== undefined).length;
        v.listener.options.onEndedWithoutWords();
        const resumed = await v.audio(seen + 1);
        expect(resumed.chunkId).not.toBe(first.chunkId);
        expect(resumed.text).toContain("second sentence");
        expect(resumed.text).not.toContain("first sentence");

        // The resumed chunk, acked later, matches its words.
        v.at(5000);
        v.controller.ackPlaybackStart({
          chunkId: resumed.chunkId,
          startedAtMs: BASE + 5000,
          durationMs: 600,
          phase: "started",
        });
        await v.sayAndWaitForDrop(resumed.text ?? "", 5100, 5800);
      } finally {
        pinned.mockRestore();
      }
    },
    testLimit(20_000),
  );
});
