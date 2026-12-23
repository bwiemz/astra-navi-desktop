/**
 * Voice during a practice (phase 9 E1). While a practice runs, his practice words drive it and his
 * answers reach its questions; the four safety stops (a plain "stop", a cancel, his takeover and
 * hands-off) also end it; "stop talking" and the other silences do not; and every safety phrase
 * reaches its own gate exactly as it does with no practice. Her fixed end line is spoken once by
 * the desktop's Speaker. Embedded, the voice reads her daemon's practice runs (a stand-in here);
 * attached, it reads the last coach payload and calls `lessons.command` (a stand-in too). Every
 * "nothing happened" is asserted once the event that proves the words were routed has arrived: the
 * brain send, or the `heard` of an answer given here.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import { AttachedDaemonClient } from "../src/daemon/attachedClient.ts";
import { DaemonIpcServer } from "../src/daemon/ipcServer.ts";
import {
  classifyControlCommand,
  ControlSeparationController,
} from "../src/core/controlSeparation.ts";
import { parseFastVoiceCommand } from "../src/core/fastVoiceCommands.ts";
import type { CoachPractice } from "../src/core/guidedCoachCore.ts";
import { ANSWER_WINDOW_MS, PRACTICE_LINES, type PracticeAction } from "../src/core/practiceRun.ts";
import type { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import { SelfEcho } from "../src/core/voice/selfEchoWords.ts";
import { afterWakeName } from "../src/core/wakeName.ts";
import { readModuleTree } from "./helpers/readModuleTree.ts";
import {
  createVoiceController,
  parsePracticeWord,
  practiceLineSpeaker,
  type PracticeWord,
  type VoiceController,
  type VoiceControllerDeps,
} from "../src/main/voiceControl.ts";
import { isSpeechPhrase } from "../src/shared/interruptionPhrases.ts";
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
/** When her line starts playing, as an offset from BASE. */
const T0 = 20_000;
const READ_OUT_MS = 3000;
/** His words start while she is still saying her line. */
const INSIDE = T0 + 1000;
/** His words start just after her line ended and its 250 ms grace ran out. */
const AFTER = T0 + READ_OUT_MS + 251;
/** How long each of his utterances lasts. */
const SPEECH_MS = 600;
/** What a healthy daemon answers to `health`. */
const HEALTHY = {
  ok: true,
  pid: process.pid,
  startedAt: null,
  uptimeMs: 1,
  safeMode: false,
  offline: null,
  subsystems: {},
};
const NAME = "Astra";

/** Every practice form and what it means (the controller's ruling, spec "Voice while a practice runs"). */
const PRACTICE_FORMS: readonly (readonly [string, PracticeWord])[] = [
  ["next", "next"],
  ["next step", "next"],
  ["hint", "hint"],
  ["show me that part again", "again"],
  ["show me again", "again"],
  ["show me that again", "again"],
  ["show me that part", "again"],
  ["done", "done"],
  ["I'm done", "done"],
  ["finished", "done"],
  ["yes", "yes"],
  ["yeah", "yes"],
  ["yep", "yes"],
  ["it did", "yes"],
  ["it worked", "yes"],
  ["no", "no"],
  ["nope", "no"],
  ["it didn't", "no"],
  ["it didn't work", "no"],
];

/**
 * Safety phrases, and whether each is one of the four stops that end a practice. The control
 * phrases come from tests/skyIntentTargetControl.test.ts, the fast-command samples from
 * tests/fastVoiceCommands.test.ts ("parses", "FORBIDDEN_WHEN_LOCKED", the lock's allowed three and
 * the watch phrases); the last few say her name first, which the practice reads past. Order matters
 * only in that both runs of a table see the same sequence.
 */
const SAFETY: readonly { words: string; ends: boolean }[] = [
  // silence_voice: quiets her voice, never ends a practice.
  { words: "stop talking", ends: false },
  { words: "Stop talking and keep going", ends: false },
  { words: "Stop reading, keep working", ends: false },
  { words: "Stop reading out loud and keep working", ends: false },
  { words: "Stop speaking, keep working", ends: false },
  { words: "Stop narrating and keep watching", ends: false },
  { words: "Don't read out loud, keep working", ends: false },
  { words: "Work quietly please", ends: false },
  { words: "Be quiet", ends: false },
  { words: "Do not talk", ends: false },
  { words: "quiet", ends: false },
  { words: "shut up", ends: false },
  { words: "shh", ends: false },
  // pointer_takeover.
  { words: "leave my mouse alone", ends: true },
  { words: "Leave my mouse alone and keep watching quietly", ends: true },
  { words: "Hands off my mouse", ends: true },
  { words: "Let me take over", ends: true },
  { words: "Don't touch my mouse", ends: true },
  { words: "Do not touch my mouse", ends: true },
  { words: "Stop moving my mouse", ends: true },
  { words: "I'll take over", ends: true },
  // cancel_task.
  { words: "Stop everything", ends: true },
  { words: "Cancel the job", ends: true },
  { words: "Please cancel the job", ends: true },
  { words: "Hey Astra, stop everything", ends: true },
  { words: "Actually, abort the task", ends: true },
  // The fast "stop".
  { words: "stop", ends: true },
  { words: "stop that", ends: true },
  { words: "cancel that", ends: true },
  { words: "belay that", ends: true },
  { words: "cancel", ends: true },
  { words: "never mind", ends: true },
  // Hands-off on ends it; off does nothing to it.
  { words: "hands off", ends: true },
  { words: "resume hands", ends: false },
  // Other fast commands.
  { words: "mute", ends: false },
  { words: "mute mic", ends: false },
  { words: "mute Astra", ends: false },
  { words: "unmute voice", ends: false },
  { words: "undo that", ends: false },
  { words: "undo last action", ends: false },
  { words: "open VS Code", ends: false },
  { words: "where were we?", ends: false },
  { words: "task status", ends: false },
  { words: "what are you doing", ends: false },
  { words: "set a 5 minute timer for tea", ends: false },
  { words: "cancel timer", ends: false },
  { words: "how much time left", ends: false },
  { words: "add 5 minutes to my timer", ends: false },
  { words: "what are you watching", ends: false },
  { words: "stop watching", ends: false },
  // Her name, then a safety phrase.
  { words: "Astra, stop", ends: true },
  { words: "Astra, never mind", ends: true },
  { words: "Hey Astra, leave my mouse alone", ends: true },
  { words: "Hey Astra, hands off", ends: true },
  { words: "Astra, stop talking", ends: false },
  { words: "Astra, be quiet", ends: false },
];

type Asking = "which-part" | "did-it-work" | null;
type Mode = "embedded" | "attached";
type AudioEvent = Extract<VoiceEvent, { type: "audio" }>;

/** Where his words went: answered here (without the brain), or to the brain. */
type Routed = { route: "here" } | { route: "brain"; text: string; overReadOut: boolean };

/** What her daemon answers to one `lessons.command`, or "fails" for no answer at all. */
type DaemonAnswer = { acted: boolean; running: boolean } | "fails";
/** It acted, and the practice runs on. */
const ACTS: DaemonAnswer = { acted: true, running: true };
/** The practice runs on, but these words did nothing (a second "done" during the check). */
const DID_NOTHING: DaemonAnswer = { acted: false, running: true };
/** No practice runs there now: it ended, or its question closed. */
const NONE_RUNNING: DaemonAnswer = { acted: false, running: false };

/** What the practice was told. */
interface PracticeLog {
  /** Commands, in order; "stop" counts in `ends` instead. */
  commands: [PracticeAction, string | undefined][];
  /** How many times it was ended as stopped (embedded `endAsStopped`, attached a "stop"). */
  ends: number;
}

interface Rig {
  controller: VoiceController;
  config: ConfigStore;
  sep: ControlSeparationController;
  log: PracticeLog;
  /** The kind of each fast command carried out here, in order. */
  fastKinds: string[];
  /**
   * Shows a practice with the question on its card, or none. Embedded, "Did it work?" is asked
   * now, by the stepped clock; attached, the payload arrives now.
   */
  practice(asking: Asking | "none"): void;
  /** Attached: hands the voice a coach payload's practice, as index.ts does. */
  payload(practice: CoachPractice | null): void;
  /** Attached: what her daemon answers to each `lessons.command` (by default, ACTS). */
  daemon: { answer: (action: PracticeAction) => DaemonAnswer };
  /** Says words that begin at `startMs` (an offset from BASE; by default later than any before). */
  say(words: string, startMs?: number): Promise<Routed>;
  /** Moves the stepped clock to `BASE + ms`. */
  at(ms: number): void;
  /** The next audio chunk sent to be played. */
  nextChunk(): Promise<AudioEvent>;
  /** Her chunk as the renderer reports it: playing from `T0` for `READ_OUT_MS`. */
  ackFromT0(chunk: AudioEvent): void;
}

interface RigOptions {
  mode?: Mode;
  /** No practice dependency at all: the voice as it was before practices. */
  noPractice?: boolean;
  needsName?: boolean;
  dryRun?: boolean;
  deps?: Partial<VoiceControllerDeps>;
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-practice-voice-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  return dir;
}

/** A listening desktop voice wired as main/index.ts wires it, on a clock the test steps. */
async function rig(options: RigOptions = {}): Promise<Rig> {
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
  let nextStart = 60_000;
  const log: PracticeLog = { commands: [], ends: 0 };
  const fastKinds: string[] = [];
  let routedNext: ((routed: Routed) => void) | null = null;
  const routed = (value: Routed): void => {
    const done = routedNext;
    routedNext = null;
    done?.(value);
  };
  const send = (text: string, sendOptions: { overReadOut?: boolean } = {}): void => {
    routed({ route: "brain", text, overReadOut: sendOptions.overReadOut === true });
  };
  const chunkWaiters: ((audio: AudioEvent) => void)[] = [];
  const daemon: Rig["daemon"] = { answer: () => ACTS };
  const record = async (
    action: PracticeAction,
    pick?: string,
  ): Promise<{ acted: boolean; running: boolean }> => {
    if (action === "stop") log.ends += 1;
    else log.commands.push([action, pick]);
    const answer = daemon.answer(action);
    if (answer === "fails") throw new Error("her daemon did not answer");
    return answer;
  };
  let shown: { lessonId: string; name: string; asking: Asking; askedAt?: number } | null = null;
  const runs = {
    active: () => shown,
    command: async (action: PracticeAction, pick?: string) => (await record(action, pick)).acted,
    endAsStopped: () => {
      log.ends += 1;
      // As PracticeRuns does: an ended practice is no longer active.
      shown = null;
      return true;
    },
  };
  const brain = {
    send: (text: string, sendOptions?: { overReadOut?: boolean }) => {
      send(text, sendOptions);
    },
    isDryRunMode: () => options.dryRun === true,
    interrupt: () => undefined,
    standingPolicy: () => ({ workspace: dir, handsOff: false }),
  } as unknown as Brain;
  const sep = new ControlSeparationController({
    isHandsOff: () => config.value.handsOff,
    releaseHands: () => true,
  });
  const practiceDeps: Partial<VoiceControllerDeps> = options.noPractice
    ? {}
    : mode === "embedded"
      ? { practiceRuns: () => runs }
      : { commandAttachedPractice: record };
  const made = createVoiceController({
    config,
    mainWindow: () => null,
    ...(mode === "embedded"
      ? { brain: () => brain }
      : {
          brain: () => null,
          isAttachedToDaemon: () => true,
          // index.ts: `daemon` is null while attached, so the desktop holds no fast memory.
          fastVoiceTimers: () => null,
          fastFollowUps: () => null,
          onSpokenSend: send,
        }),
    ...practiceDeps,
    ...(options.dryRun === true ? { isDryRunMode: () => true } : {}),
    sendToWindow: (channel, payload) => {
      const event = payload as VoiceEvent | undefined;
      if (channel !== "voice:event" || !event) return;
      if (event.type === "heard" && event.noReply === true) routed({ route: "here" });
      else if (event.type === "audio" && event.chunkId !== undefined) {
        for (const waiter of chunkWaiters.splice(0)) waiter(event);
      }
    },
    spatialBinder: { capture: async () => null } as unknown as SpatialContextBinder,
    interruptBrain: () => undefined,
    rebuildTrayMenu: () => undefined,
    fastVoice: {
      onResult: (result) => {
        if (result.matched) fastKinds.push(result.commandKind);
      },
      listApps: async () => [],
    },
    voiceCommandHandlers: {
      setHandsOff: (enabled: boolean) => {
        sep.onHandsOff(enabled);
        return config.update({ handsOff: enabled });
      },
    },
    holdHands: () => true,
    controlSeparation: () => sep,
    now: () => new Date(clock),
    selfEcho: new SelfEcho({ now: () => clock }),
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
  cleanups.push(() => made.dispose());
  await made.createVoice();
  const listener = made.listener() as unknown as {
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
  };
  listener.warm = async () => undefined;
  made.setListening(true);
  expect(made.listening()).toBe(true);
  return {
    controller: made,
    config,
    sep,
    log,
    fastKinds,
    practice: (asking) => {
      const lesson = { lessonId: "lesson-1", name: "Export the hero" };
      if (mode === "embedded") {
        shown =
          asking === "none"
            ? null
            : { ...lesson, asking, ...(asking === "did-it-work" ? { askedAt: clock } : {}) };
      } else {
        made.notePracticePayload(
          asking === "none" ? null : { ...lesson, ...(asking ? { asking } : {}) },
        );
      }
    },
    payload: (practice) => made.notePracticePayload(practice),
    daemon,
    say: (words, startMs) => {
      const start = startMs ?? (nextStart += 2_000);
      const result = new Promise<Routed>((resolve) => {
        routedNext = resolve;
      });
      clock = BASE + start + SPEECH_MS;
      listener.options.onUtterance(words, 120, null, STATS, {
        speechStartAt: BASE + start,
        speechEndAt: BASE + start + SPEECH_MS,
      });
      return result;
    },
    at: (ms) => {
      clock = BASE + ms;
    },
    nextChunk: () =>
      new Promise<AudioEvent>((resolve) => {
        chunkWaiters.push(resolve);
      }),
    ackFromT0: (chunk) => {
      clock = BASE + T0;
      made.ackPlaybackStart({
        chunkId: chunk.chunkId,
        startedAtMs: BASE + T0,
        durationMs: READ_OUT_MS,
        phase: "started",
      });
    },
  };
}

/** What a safety phrase came to, as far as anything outside the practice can tell. */
interface Outcome {
  words: string;
  routed: Routed;
  fast: string | null;
  control: string | null;
  handsOff: boolean;
  takeover: boolean;
  muted: { mic: boolean; voice: boolean };
}

/**
 * Says each phrase in turn, with her voice out or silent; returns what each came to and how many
 * practice ends each made.
 */
async function runTable(
  v: Rig,
  table: readonly { words: string }[],
  voiceOut = false,
  /** Put up before each phrase, as the one before may have ended it. */
  practice?: Asking,
): Promise<{ outcomes: Outcome[]; ends: number[] }> {
  const outcomes: Outcome[] = [];
  const ends: number[] = [];
  for (const { words } of table) {
    if (practice !== undefined) v.practice(practice);
    // Her voice out: the silences act on it (silent, they go to the brain).
    if (voiceOut) v.controller.setSpeakerPlaying(true);
    const receiptBefore = v.controller.lastControlReceipt();
    const fastBefore = v.fastKinds.length;
    const endsBefore = v.log.ends;
    const routedTo = await v.say(words);
    const receipt = v.controller.lastControlReceipt();
    outcomes.push({
      words,
      routed: routedTo,
      fast: v.fastKinds.length > fastBefore ? (v.fastKinds.at(-1) ?? null) : null,
      control: receipt !== receiptBefore ? (receipt?.command ?? null) : null,
      handsOff: v.config.value.handsOff,
      takeover: v.sep.isPointerTakeoverActive(),
      muted: v.controller.muteState(),
    });
    ends.push(v.log.ends - endsBefore);
    v.controller.setSpeakerPlaying(false);
    // A mute (or "stop listening") would stop the next phrase being heard at all.
    v.controller.setMuted({ mic: false, voice: false });
    v.controller.setListening(true);
  }
  return { outcomes, ends };
}

const HERE: Routed = { route: "here" };
const toBrain = (text: string, overReadOut = false): Routed => ({
  route: "brain",
  text,
  overReadOut,
});

/** Whether `needle`'s words stand, in order and together, among `haystack`'s. */
function holdsWords(haystack: string, needle: string): boolean {
  const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  const hay = words(haystack);
  const want = words(needle);
  if (want.length === 0) return false;
  for (let i = 0; i + want.length <= hay.length; i += 1) {
    if (want.every((w, k) => hay[i + k] === w)) return true;
  }
  return false;
}

describe("parsePracticeWord", () => {
  it("maps every form, as a whole utterance only", () => {
    for (const [form, word] of PRACTICE_FORMS) {
      expect(parsePracticeWord(form), form).toBe(word);
      expect(parsePracticeWord(`  ${form.toUpperCase()}.  `), form).toBe(word);
      expect(parsePracticeWord(`${form}!`), form).toBe(word);
    }
    expect(parsePracticeWord("I’m done")).toBe("done");
    expect(parsePracticeWord("It didn’t work?")).toBe("no");
    expect(parsePracticeWord("show  me   again")).toBe("again");
    for (const said of [
      "next week",
      "done with that email",
      "hint please",
      "yes please",
      "no thanks",
      "no, stop",
      "show me how to export",
      "finished the report",
      "it did not",
      "",
      "   ",
      "2",
    ]) {
      expect(parsePracticeWord(said), said).toBeNull();
    }
  });

  it("no form is, holds or is held in a safety, wake or fast phrase", () => {
    for (const [form] of PRACTICE_FORMS) {
      expect(classifyControlCommand(form), form).toBeNull();
      expect(classifyControlCommand(form, { wakeNames: [NAME] }), form).toBeNull();
      expect(parseFastVoiceCommand(form), form).toBeNull();
      expect(afterWakeName(form, [], NAME), form).toBeNull();
      expect(isSpeechPhrase(form, NAME), form).toBe(false);
      for (const { words } of SAFETY) {
        expect(holdsWords(words, form), `${words} / ${form}`).toBe(false);
        expect(holdsWords(form, words), `${form} / ${words}`).toBe(false);
      }
    }
    for (const { words } of SAFETY) expect(parsePracticeWord(words), words).toBeNull();
  });
});

describe("embedded: her daemon's practice runs in this process", () => {
  it(
    "a practice word reaches the practice without the brain; with none running it goes to the brain",
    async () => {
      const v = await rig();
      expect(await v.say("hint")).toEqual(toBrain("hint"));
      expect(await v.say("next")).toEqual(toBrain("next"));
      expect(v.log.commands).toEqual([]);

      v.practice(null);
      for (const [form, word] of PRACTICE_FORMS) {
        if (word === "yes" || word === "no") continue;
        expect(await v.say(form), form).toEqual(HERE);
        expect(v.log.commands.at(-1), form).toEqual([word, undefined]);
      }
      expect(v.log.ends).toBe(0);

      v.practice("none");
      expect(await v.say("hint")).toEqual(toBrain("hint"));
      expect(await v.say("done")).toEqual(toBrain("done"));

      // With no practice dependency at all, the words are what they were before practices.
      const before = await rig({ noPractice: true });
      expect(await before.say("hint")).toEqual(toBrain("hint"));
      expect(await before.say("next")).toEqual(toBrain("next"));
    },
    testLimit(20_000),
  );

  it(
    "yes and no answer only 'Did it work?'; a number or title words answer only 'Which part?'",
    async () => {
      const v = await rig();
      v.practice(null);
      expect(await v.say("yes")).toEqual(toBrain("yes"));
      expect(await v.say("no")).toEqual(toBrain("no"));
      expect(await v.say("2")).toEqual(toBrain("2"));
      expect(await v.say("Choose Export")).toEqual(toBrain("Choose Export"));
      expect(v.log).toEqual({ commands: [], ends: 0 });

      v.practice("which-part");
      expect(await v.say("2")).toEqual(HERE);
      expect(await v.say("Choose Export")).toEqual(HERE);
      // A yes is no answer here: it is his pick like any other words.
      expect(await v.say("yes")).toEqual(HERE);
      // The practice words act as themselves under "Which part?" too.
      expect(await v.say("done")).toEqual(HERE);
      expect(await v.say("next")).toEqual(HERE);
      expect(await v.say("show me again")).toEqual(HERE);
      expect(v.log.commands).toEqual([
        ["pick", "2"],
        ["pick", "Choose Export"],
        ["pick", "yes"],
        ["done", undefined],
        ["next", undefined],
        ["again", undefined],
      ]);
      // Words another gate answers without the brain go on to it (with no coach here, the brain).
      expect(await v.say("stop coaching")).toEqual(toBrain("stop coaching"));
      expect(await v.say("read me the exact command")).toEqual(
        toBrain("read me the exact command"),
      );
      // Words longer than her daemon takes as a pick are no part's name: they go on, whole.
      const long = `the part ${"where I choose the export settings ".repeat(6)}`.slice(0, 201);
      expect(long).toHaveLength(201);
      expect(await v.say(long)).toEqual(toBrain(long));
      expect(await v.say(long.slice(0, 200))).toEqual(HERE);
      expect(v.log.commands).toHaveLength(7);
      expect(v.log.commands.at(-1)).toEqual(["pick", long.slice(0, 200)]);
      expect(v.log.ends).toBe(0);

      v.log.commands.length = 0;
      v.practice("did-it-work");
      expect(await v.say("yes")).toEqual(HERE);
      expect(await v.say("It worked.")).toEqual(HERE);
      expect(await v.say("nope")).toEqual(HERE);
      expect(v.log.commands).toEqual([
        ["yes", undefined],
        ["yes", undefined],
        ["no", undefined],
      ]);
      expect(v.log.ends).toBe(0);
      // Anything else closes the question unanswered first, then goes on as it would.
      expect(await v.say("2")).toEqual(toBrain("2"));
      expect(v.log.ends).toBe(1);
      v.practice("did-it-work");
      expect(await v.say("what time is it")).toEqual(toBrain("what time is it"));
      v.practice("did-it-work");
      expect(await v.say("next")).toEqual(toBrain("next"));
      expect(v.log.ends).toBe(3);
      expect(v.log.commands).toHaveLength(3);
    },
    testLimit(20_000),
  );

  for (const needsName of [false, true]) {
    it(
      `her name before his words is read past (her name ${needsName ? "required" : "not required"})`,
      async () => {
        const v = await rig({ needsName });
        v.practice(null);
        expect(await v.say("Astra, hint")).toEqual(HERE);
        v.practice("which-part");
        expect(await v.say("Astra, 2")).toEqual(HERE);
        v.practice("did-it-work");
        expect(await v.say("Hey Astra, yes")).toEqual(HERE);
        expect(v.log.commands).toEqual([
          ["hint", undefined],
          ["pick", "2"],
          ["yes", undefined],
        ]);
        // Her name alone is no answer and closes nothing; her name and a stop still stop.
        expect((await v.say("Astra")).route).toBe(needsName ? "here" : "brain");
        expect(v.log.ends).toBe(0);
        expect(await v.say("Astra, stop")).toEqual(HERE);
        expect(v.fastKinds.at(-1)).toBe("stop");
        expect(v.log.commands).toHaveLength(3);
      },
      testLimit(20_000),
    );
  }

  it(
    "a yes or no said after the answer window is unrelated words: it closes the question and reaches the brain",
    async () => {
      const v = await rig();
      v.at(100_000);
      v.practice("did-it-work");
      // ANSWER_WINDOW_MS after the question still counts ("more than" it does not).
      expect(await v.say("yes", 100_000 + ANSWER_WINDOW_MS - SPEECH_MS)).toEqual(HERE);
      expect(v.log).toEqual({ commands: [["yes", undefined]], ends: 0 });

      v.at(200_000);
      v.practice("did-it-work");
      expect(await v.say("yes", 200_000 + ANSWER_WINDOW_MS + 1 - SPEECH_MS)).toEqual(
        toBrain("yes"),
      );
      expect(v.log.commands).toHaveLength(1);
      expect(v.log.ends).toBe(1);
      expect(await v.say("no")).toEqual(toBrain("no"));
      expect(v.log.commands).toHaveLength(1);
    },
    testLimit(20_000),
  );

  it(
    "a plain stop, a cancel, his takeover and hands-off end it; 'stop talking' and 'resume hands' do not",
    async () => {
      const v = await rig();
      v.practice(null);
      expect(await v.say("stop")).toEqual(HERE);
      expect(v.fastKinds.at(-1)).toBe("stop");
      expect(v.log.ends).toBe(1);

      expect(await v.say("Stop everything")).toEqual(HERE);
      expect(v.controller.lastControlReceipt()?.command).toBe("cancel_task");
      expect(v.log.ends).toBe(2);

      expect(await v.say("leave my mouse alone")).toEqual(HERE);
      expect(v.controller.lastControlReceipt()?.command).toBe("pointer_takeover");
      expect(v.sep.isPointerTakeoverActive()).toBe(true);
      expect(v.log.ends).toBe(3);

      expect(await v.say("hands off")).toEqual(HERE);
      expect(v.config.value.handsOff).toBe(true);
      expect(v.log.ends).toBe(4);

      expect(await v.say("resume hands")).toEqual(HERE);
      expect(v.config.value.handsOff).toBe(false);
      expect(v.log.ends).toBe(4);

      // "Stop talking" with her voice silent goes to the brain; with it out, it quiets her. Neither
      // ends the practice, nor does "be quiet".
      expect(await v.say("stop talking")).toEqual(toBrain("stop talking"));
      v.controller.setSpeakerPlaying(true);
      expect(await v.say("stop talking")).toEqual(HERE);
      v.controller.setSpeakerPlaying(true);
      expect(await v.say("Be quiet")).toEqual(HERE);
      expect(v.controller.lastControlReceipt()?.command).toBe("silence_voice");
      v.controller.setSpeakerPlaying(false);
      v.controller.stopSpeaking();
      expect(v.log.ends).toBe(4);
      expect(v.log.commands).toEqual([]);
    },
    testLimit(20_000),
  );

  it(
    "the fast 'hands off' ends it too, where the coach's dispatcher does not take the words",
    async () => {
      const v = await rig();
      v.practice(null);
      const words = "please hands off";
      expect(parseFastVoiceCommand(words)).toMatchObject({ kind: "hands_off", enabled: true });
      expect(await v.say(words)).toEqual(HERE);
      expect(v.fastKinds.at(-1)).toBe("hands_off");
      expect(v.config.value.handsOff).toBe(true);
      expect(v.log.ends).toBe(1);
    },
    testLimit(20_000),
  );

  it(
    "in preview a practice word is answered here and nothing is sent; no stop ends it",
    async () => {
      const v = await rig({ dryRun: true });
      v.practice(null);
      expect(await v.say("hint")).toEqual(HERE);
      expect(await v.say("stop")).toEqual(HERE);
      v.practice("did-it-work");
      expect(await v.say("yes")).toEqual(HERE);
      expect((await v.say("what time is it")).route).toBe("brain");
      expect(v.log).toEqual({ commands: [], ends: 0 });
    },
    testLimit(20_000),
  );

  it(
    "practice runs that fail never stop his words reaching every gate after them",
    async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const broken = await rig({
        deps: {
          practiceRuns: () => {
            throw new Error("practice runs unavailable");
          },
        },
      });
      expect(await broken.say("hint")).toEqual(toBrain("hint"));
      expect(await broken.say("stop")).toEqual(HERE);
      expect(broken.fastKinds.at(-1)).toBe("stop");

      const rejecting = await rig({
        deps: {
          practiceRuns: () => ({
            active: () => ({ lessonId: "lesson-1", name: "Export the hero", asking: null }),
            command: () => Promise.reject(new Error("the coach refused")),
            endAsStopped: () => {
              throw new Error("the card could not close");
            },
          }),
        },
      });
      expect(await rejecting.say("hint")).toEqual(HERE);
      expect(await rejecting.say("stop")).toEqual(HERE);
      expect(rejecting.fastKinds.at(-1)).toBe("stop");
      expect(await rejecting.say("leave my mouse alone")).toEqual(HERE);
      expect(rejecting.sep.isPointerTakeoverActive()).toBe(true);
    },
    testLimit(20_000),
  );
});

describe("attached: her daemon runs the practice", () => {
  it(
    "while the last payload shows a practice, its words go to lessons.command; when null, to the brain",
    async () => {
      const v = await rig({ mode: "attached" });
      expect(await v.say("hint")).toEqual(toBrain("hint"));

      v.practice(null);
      expect(await v.say("hint")).toEqual(HERE);
      expect(await v.say("show me that part again")).toEqual(HERE);
      expect(await v.say("done")).toEqual(HERE);
      expect(await v.say("yes")).toEqual(toBrain("yes"));
      expect(v.log.commands).toEqual([
        ["hint", undefined],
        ["again", undefined],
        ["done", undefined],
      ]);

      v.practice("which-part");
      expect(await v.say("3")).toEqual(HERE);
      expect(v.log.commands.at(-1)).toEqual(["pick", "3"]);

      v.practice("did-it-work");
      expect(await v.say("it didn't work")).toEqual(HERE);
      expect(v.log.commands.at(-1)).toEqual(["no", undefined]);
      expect(v.log.ends).toBe(0);
      expect(await v.say("what time is it")).toEqual(toBrain("what time is it"));
      expect(v.log.ends).toBe(1);

      v.practice("none");
      expect(await v.say("next")).toEqual(toBrain("next"));
      expect(await v.say("stop")).toEqual(HERE);
      expect(v.log.commands).toHaveLength(5);
      expect(v.log.ends).toBe(1);
    },
    testLimit(20_000),
  );

  it(
    "the four stops ask her daemon to end it; 'stop talking' does not",
    async () => {
      const v = await rig({ mode: "attached" });
      v.practice(null);
      expect(await v.say("stop")).toEqual(HERE);
      expect(await v.say("Cancel the job")).toEqual(HERE);
      expect(await v.say("Let me take over")).toEqual(HERE);
      expect(await v.say("hands off")).toEqual(HERE);
      expect(v.log.ends).toBe(4);
      expect(await v.say("stop talking")).toEqual(toBrain("stop talking"));
      expect(v.log.ends).toBe(4);
      expect(v.log.commands).toEqual([]);
    },
    testLimit(20_000),
  );

  it(
    "words her daemon did nothing with while its practice runs are answered here, and the practice stays",
    async () => {
      const v = await rig({ mode: "attached" });
      v.practice(null);
      // A hint on a step already showing its title: nothing to add, the practice runs on.
      v.daemon.answer = (action) => (action === "hint" ? DID_NOTHING : ACTS);
      expect(await v.say("hint")).toEqual(HERE);
      expect(await v.say("hint")).toEqual(HERE);
      // Still noted: his next practice word still goes to her daemon, and a stop still ends it.
      expect(await v.say("next")).toEqual(HERE);
      expect(v.log.commands).toEqual([
        ["hint", undefined],
        ["hint", undefined],
        ["next", undefined],
      ]);
      expect(await v.say("stop")).toEqual(HERE);
      expect(v.fastKinds.at(-1)).toBe("stop");
      expect(v.log.ends).toBe(1);
    },
    testLimit(20_000),
  );

  it(
    "a second 'done' while her daemon checks the outcome is answered here and never reaches the brain",
    async () => {
      const v = await rig({ mode: "attached" });
      v.practice(null);
      expect(await v.say("done")).toEqual(HERE);
      // During the check every word but a stop does nothing there, and the practice runs on.
      v.daemon.answer = (action) => (action === "stop" ? ACTS : DID_NOTHING);
      expect(await v.say("done")).toEqual(HERE);
      expect(await v.say("I'm done")).toEqual(HERE);
      expect(await v.say("next")).toEqual(HERE);
      expect(v.log.commands).toEqual([
        ["done", undefined],
        ["done", undefined],
        ["done", undefined],
        ["next", undefined],
      ]);
      expect(v.log.ends).toBe(0);
      // The verdict's end line arrives: that card is over, and his words go to the brain again.
      v.payload({
        lessonId: "lesson-1",
        name: "Export the hero",
        say: PRACTICE_LINES.passed("hero.fbx", "Exports"),
      });
      expect(await v.say("done")).toEqual(toBrain("done"));
      expect(v.log.commands).toHaveLength(4);
    },
    testLimit(20_000),
  );

  it(
    "words that leave no practice running there go on to the brain, and the card is forgotten",
    async () => {
      const v = await rig({ mode: "attached" });
      v.practice(null);
      v.daemon.answer = () => NONE_RUNNING;
      expect(await v.say("hint")).toEqual(toBrain("hint"));
      expect(v.log.commands).toEqual([["hint", undefined]]);
      // The practice it showed is stale: the next words are not even asked about, and a stop
      // has no practice to end.
      expect(await v.say("next")).toEqual(toBrain("next"));
      expect(v.log.commands).toHaveLength(1);
      expect(await v.say("stop")).toEqual(HERE);
      expect(v.log.ends).toBe(0);

      v.practice(null);
      v.daemon.answer = () => ACTS;
      expect(await v.say("hint")).toEqual(HERE);
      expect(v.log.commands).toHaveLength(2);
    },
    testLimit(20_000),
  );

  it(
    "a word her daemon does not answer is taken here, nothing goes to the brain, and the card is forgotten",
    async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const v = await rig({ mode: "attached" });
      v.practice(null);
      v.daemon.answer = () => "fails";
      // A "done" that fails is not sent on: her brain is in that daemon, and could praise it.
      expect(await v.say("done")).toEqual(HERE);
      expect(v.log.commands).toEqual([["done", undefined]]);
      // Forgotten: the next words are not asked about and go on as they would.
      expect(await v.say("next")).toEqual(toBrain("next"));
      expect(v.log.commands).toHaveLength(1);

      v.practice("did-it-work");
      expect(await v.say("yes")).toEqual(HERE);
      expect(await v.say("no")).toEqual(toBrain("no"));

      v.practice("which-part");
      expect(await v.say("2")).toEqual(HERE);
      expect(await v.say("3")).toEqual(toBrain("3"));
      expect(v.log.commands).toEqual([
        ["done", undefined],
        ["yes", undefined],
        ["pick", "2"],
      ]);

      // A payload showing a practice again is driven again.
      v.practice(null);
      v.daemon.answer = () => ACTS;
      expect(await v.say("hint")).toEqual(HERE);
      expect(v.log.commands).toHaveLength(4);
    },
    testLimit(20_000),
  );

  it(
    "a yes her daemon finds past its own answer window reaches the brain: the question closed there",
    async () => {
      const v = await rig({ mode: "attached" });
      v.at(100_000);
      v.practice("did-it-work");
      // In time by this desktop's clock, late by her daemon's: it closes the question, runs nothing.
      v.daemon.answer = (action) => (action === "yes" ? NONE_RUNNING : ACTS);
      expect(await v.say("yes", 100_000 + 2_000)).toEqual(toBrain("yes"));
      expect(v.log.commands).toEqual([["yes", undefined]]);
      expect(v.log.ends).toBe(0);
      // Forgotten: a no after it is plain words too.
      expect(await v.say("no", 100_000 + 4_000)).toEqual(toBrain("no"));
      expect(v.log.commands).toHaveLength(1);
    },
    testLimit(20_000),
  );

  it(
    "a card showing its end line is not a running practice; one with a question, or no line yet, is",
    async () => {
      const v = await rig({ mode: "attached" });
      const lesson = { lessonId: "lesson-1", name: "Export the hero" };
      v.payload({ ...lesson, say: PRACTICE_LINES.passed("hero.fbx", "Exports") });
      expect(await v.say("next")).toEqual(toBrain("next"));
      expect(await v.say("done")).toEqual(toBrain("done"));
      expect(v.log.commands).toEqual([]);
      // A stop still asks her daemon to close the card left up.
      expect(await v.say("stop")).toEqual(HERE);
      expect(v.log.ends).toBe(1);

      v.payload({ ...lesson, say: PRACTICE_LINES.cannotCheck, asking: "did-it-work" });
      expect(await v.say("it worked")).toEqual(HERE);
      expect(v.log.commands).toEqual([["yes", undefined]]);

      v.payload({ ...lesson });
      expect(await v.say("hint")).toEqual(HERE);
      expect(v.log.commands.at(-1)).toEqual(["hint", undefined]);
    },
    testLimit(20_000),
  );

  it(
    "a late yes is unrelated words there too: the window runs from the payload that first asked",
    async () => {
      const v = await rig({ mode: "attached" });
      const asked = {
        lessonId: "lesson-1",
        name: "Export the hero",
        say: PRACTICE_LINES.cannotCheck,
        asking: "did-it-work" as const,
      };
      v.at(100_000);
      v.payload(asked);
      // The same question sent again keeps the time it was first asked.
      v.at(150_000);
      v.payload({ ...asked });
      expect(await v.say("yes", 100_000 + ANSWER_WINDOW_MS + 1 - SPEECH_MS)).toEqual(
        toBrain("yes"),
      );
      expect(v.log).toEqual({ commands: [], ends: 1 });

      // A new question starts a new window.
      v.payload(null);
      v.at(300_000);
      v.payload(asked);
      expect(await v.say("nope", 300_000 + ANSWER_WINDOW_MS - SPEECH_MS)).toEqual(HERE);
      expect(v.log.commands).toEqual([["no", undefined]]);
    },
    testLimit(20_000),
  );

  it(
    "the practice it showed is forgotten when the link to her daemon drops, and when it opens again",
    async () => {
      const dir = await tempDir();
      const socketPath = join(dir, "daemon.sock");
      const tokenFile = join(dir, "daemon.token");
      const make = (): DaemonIpcServer =>
        new DaemonIpcServer({
          socketPath,
          tokenFile,
          handlers: { health: () => HEALTHY, ping: () => ({ ok: true }) },
        });
      let server = make();
      await server.start();
      cleanups.push(() => server.stop());
      const client = new AttachedDaemonClient({ socketPath, tokenFile });
      cleanups.push(() => client.detach());
      await client.connectAndVerify();

      const v = await rig({ mode: "attached" });
      let changed: (() => void) | null = null;
      // As index.ts wires it.
      client.onLinkChange(() => {
        v.controller.notePracticePayload(null);
        changed?.();
      });

      v.practice(null);
      expect(await v.say("hint")).toEqual(HERE);
      const dropped = new Promise<void>((resolve) => {
        changed = resolve;
      });
      await server.stop();
      server = make();
      await server.start();
      await dropped;
      expect(await v.say("hint")).toEqual(toBrain("hint"));

      v.practice(null);
      const reopened = new Promise<void>((resolve) => {
        changed = resolve;
      });
      await client.ping();
      await reopened;
      expect(await v.say("hint")).toEqual(toBrain("hint"));
      expect(v.log.commands).toEqual([["hint", undefined]]);
    },
    testLimit(20_000),
  );

  it(
    "with no hands-off switch here, 'hands off' goes to her daemon as words and still ends it",
    async () => {
      const v = await rig({ mode: "attached", deps: { voiceCommandHandlers: {} } });
      v.practice(null);
      expect(await v.say("hands off")).toEqual(toBrain("hands off"));
      expect(v.log.ends).toBe(1);
      expect(await v.say("resume hands")).toEqual(toBrain("resume hands"));
      expect(v.log.ends).toBe(1);
    },
    testLimit(20_000),
  );
});

describe("safety phrases reach their own gates exactly as with no practice", () => {
  for (const mode of ["embedded", "attached"] as const) {
    for (const voiceOut of [false, true]) {
      it(
        `${mode}, her voice ${voiceOut ? "out" : "silent"}: with a practice, under each question, every phrase comes to the same`,
        async () => {
          const baseline = await runTable(await rig({ mode, noPractice: true }), SAFETY, voiceOut);
          const stopSites = SAFETY.map((s) => (s.ends ? 1 : 0));
          // With her voice out, "stop reading" and "stop talking" are answered before any of this.
          const reachesPractice = SAFETY.map((s) => !(voiceOut && isSpeechPhrase(s.words, NAME)));
          for (const asking of [null, "which-part", "did-it-work"] as const) {
            const v = await rig({ mode });
            const got = await runTable(v, SAFETY, voiceOut, asking);
            expect(got.outcomes, String(asking)).toEqual(baseline.outcomes);
            // None was taken as a practice word, a pick or an answer.
            expect(v.log.commands, String(asking)).toEqual([]);
            // Each stop ends it; under "Did it work?" every phrase that reaches it also closes the
            // question first.
            expect(got.ends, String(asking)).toEqual(
              asking === "did-it-work"
                ? stopSites.map((n, i) => n + (reachesPractice[i] ? 1 : 0))
                : stopSites,
            );
          }
        },
        testLimit(40_000),
      );
    }
  }
});

describe("words over her spoken line naming his file", () => {
  it(
    "are never practice words or answers: they reach the brain flagged, and a stop still stops",
    async () => {
      const v = await rig();
      v.practice("did-it-work");
      v.at(T0 - 2000);
      const chunk = v.nextChunk();
      // A line naming his file is spoken as outside text, as a read-out is.
      v.controller.sayPracticeLine(PRACTICE_LINES.stillWriting("hero.fbx", "Exports"), true);
      v.ackFromT0(await chunk);

      expect(await v.say("yes", INSIDE)).toEqual(toBrain("yes", true));
      expect(await v.say("Choose Export", INSIDE)).toEqual(toBrain("Choose Export", true));
      // Over the line nothing closes the question either: the words may be hers.
      expect(v.log).toEqual({ commands: [], ends: 0 });
      // After it, his yes answers.
      expect(await v.say("yes", AFTER)).toEqual(HERE);
      expect(v.log.commands).toEqual([["yes", undefined]]);

      v.practice(null);
      expect(await v.say("next", INSIDE)).toEqual(toBrain("next", true));
      v.practice("which-part");
      expect(await v.say("2", INSIDE)).toEqual(toBrain("2", true));
      expect(v.log.commands).toEqual([["yes", undefined]]);
      // A stop over it acts, and ends the practice.
      expect(await v.say("stop", INSIDE)).toEqual(HERE);
      expect(v.fastKinds.at(-1)).toBe("stop");
      expect(v.log.ends).toBe(1);
    },
    testLimit(20_000),
  );
});

describe("her fixed end line", () => {
  it(
    "is spoken once per new line, as outside text only when it names his file; repeated, empty, muted or locked, it is not",
    async () => {
      let locked = false;
      const v = await rig({ deps: { isScreenLocked: () => locked } });
      const speaker = v.controller.speaker();
      if (!speaker) throw new Error("expected a speaker");
      const said = vi.spyOn(speaker, "say");
      const speak = practiceLineSpeaker((line, outsideText) =>
        v.controller.sayPracticeLine(line, outsideText),
      );
      const card = (sessionId: string, say?: string, namesFile = false) => ({
        sessionId,
        practice: {
          lessonId: "lesson-1",
          name: "Export the hero",
          ...(say === undefined ? {} : { say }),
          ...(namesFile ? { sayNamesFile: true as const } : {}),
        },
      });
      const line = PRACTICE_LINES.passed("hero.fbx", "Exports");

      speak(card("s1", line, true));
      speak(card("s1", line, true));
      expect(said.mock.calls).toEqual([[line, { outsideText: true }]]);

      speak(card("s1"));
      speak(card("s1", ""));
      speak(card("s1", "   "));
      speak(null);
      speak({ sessionId: "s1" });
      expect(said).toHaveBeenCalledTimes(1);

      speak(card("s1", PRACTICE_LINES.saidYes));
      expect(said).toHaveBeenCalledTimes(2);
      // The same line in a new practice session is new.
      speak(card("s2", PRACTICE_LINES.saidYes));
      expect(said).toHaveBeenCalledTimes(3);
      // A line naming no file of his is her own words, not outside text.
      expect(said.mock.calls.at(-1)).toEqual([PRACTICE_LINES.saidYes, { outsideText: false }]);

      v.controller.setMuted({ voice: true });
      v.controller.sayPracticeLine(PRACTICE_LINES.saidNo);
      v.controller.setMuted({ voice: false });
      locked = true;
      v.controller.sayPracticeLine(PRACTICE_LINES.saidNo);
      locked = false;
      v.controller.sayPracticeLine("  ");
      expect(said).toHaveBeenCalledTimes(3);
      v.controller.sayPracticeLine(PRACTICE_LINES.saidNo);
      expect(said).toHaveBeenCalledTimes(4);
    },
    testLimit(20_000),
  );

  it("index.ts speaks it from both coach:step handlers and never makes practice runs of its own", async () => {
    const src = await readFile(join(import.meta.dirname, "../src/main/index.ts"), "utf8");
    const voiceDeps = src.slice(src.indexOf("const voice = createVoiceController({"));
    const deps = voiceDeps.slice(0, voiceDeps.indexOf("\n});"));
    expect(deps).toContain("practiceRuns: () => daemon?.getPracticeRuns() ?? null,");
    expect(deps).toContain(
      'remote.call<{ acted?: unknown; running?: unknown } | null>(\n      "lessons.command",',
    );
    expect(deps).toContain(
      "return { acted: answer?.acted === true, running: answer?.running === true };",
    );
    expect(src).toContain(
      "const speakPracticeLine = practiceLineSpeaker((line, outsideText) =>\n  voice.sayPracticeLine(line, outsideText),\n);",
    );
    const embedded = src.slice(src.indexOf("onCoachStep: (payload) => {"));
    expect(embedded.slice(0, embedded.indexOf('"coach:step"'))).toContain(
      "speakPracticeLine(payload);",
    );
    const attached = src.slice(src.indexOf('} else if (ev.event === "coach:step") {'));
    const attachedHandler = attached.slice(0, attached.indexOf("sendToWindow("));
    expect(attachedHandler).toContain(
      "voice.notePracticePayload(payload?.active ? (payload.practice ?? null) : null);",
    );
    expect(attachedHandler).toContain("speakPracticeLine(payload);");
    // A dropped or reopened link forgets the practice it showed, and detaching unhooks that.
    expect(src).toContain(
      "unsubscribeAttachedLink = attachedClient.onLinkChange(() => voice.notePracticePayload(null));",
    );
    expect(src).toMatch(/unsubscribeAttachedLink\?\.\(\);\n\s*unsubscribeAttachedLink = null;/);
    const mainTree = await readModuleTree(join(import.meta.dirname, ".."), "src/main/index.ts");
    expect(mainTree).not.toMatch(/new PracticeRuns\(/);
  });
});
