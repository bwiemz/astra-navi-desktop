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
import {
  classifyControlCommand,
  ControlSeparationController,
} from "../src/core/controlSeparation.ts";
import { parseFastVoiceCommand } from "../src/core/fastVoiceCommands.ts";
import { PRACTICE_LINES, type PracticeAction } from "../src/core/practiceRun.ts";
import type { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import { SelfEcho } from "../src/core/voice/selfEchoWords.ts";
import { afterWakeName } from "../src/core/wakeName.ts";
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
 * the watch phrases); the wake forms say her name before words that would be a practice word or a
 * pick alone. Order matters only in that both runs of a table see the same sequence.
 */
const SAFETY: readonly { words: string; ends: boolean; wake?: true }[] = [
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
  // Her name, with words after it.
  { words: "Hey Astra, next", ends: false, wake: true },
  { words: "Astra, yes", ends: false, wake: true },
  { words: "Astra, 2", ends: false, wake: true },
];

type Asking = "which-part" | "did-it-work" | null;
type Mode = "embedded" | "attached";
type AudioEvent = Extract<VoiceEvent, { type: "audio" }>;

/** Where his words went: answered here (without the brain), or to the brain. */
type Routed = { route: "here" } | { route: "brain"; text: string; overReadOut: boolean };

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
  /** Shows a practice with the question on its card, or none. */
  practice(asking: Asking | "none"): void;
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
  const record = async (action: PracticeAction, pick?: string): Promise<boolean> => {
    if (action === "stop") log.ends += 1;
    else log.commands.push([action, pick]);
    return true;
  };
  let shown: { lessonId: string; name: string; asking: Asking } | null = null;
  const runs = {
    active: () => shown,
    command: record,
    endAsStopped: () => {
      log.ends += 1;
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
      if (mode === "embedded") shown = asking === "none" ? null : { ...lesson, asking };
      else
        made.notePracticePayload(
          asking === "none" ? null : { ...lesson, ...(asking ? { asking } : {}) },
        );
    },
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
): Promise<{ outcomes: Outcome[]; ends: number[] }> {
  const outcomes: Outcome[] = [];
  const ends: number[] = [];
  for (const { words } of table) {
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
      for (const { words, wake } of SAFETY) {
        if (wake) continue;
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
      // His whole next words are his pick, a practice word or a yes included.
      expect(await v.say("yes")).toEqual(HERE);
      expect(await v.say("next")).toEqual(HERE);
      expect(v.log.commands).toEqual([
        ["pick", "2"],
        ["pick", "Choose Export"],
        ["pick", "yes"],
        ["pick", "next"],
      ]);
      // Words another gate answers without the brain go on to it (with no coach here, the brain).
      expect(await v.say("stop coaching")).toEqual(toBrain("stop coaching"));
      expect(await v.say("read me the exact command")).toEqual(
        toBrain("read me the exact command"),
      );
      expect(v.log.commands).toHaveLength(4);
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
      expect(await v.say("what time is it")).toEqual(toBrain("what time is it"));
      expect(await v.say("next")).toEqual(toBrain("next"));
      expect(v.log.ends).toBe(3);
      expect(v.log.commands).toHaveLength(3);
    },
    testLimit(20_000),
  );

  it(
    "her name before a practice word is the wake gate's, as ever: what follows it is the word",
    async () => {
      const v = await rig({ needsName: true });
      v.practice(null);
      expect(await v.say("Astra, hint")).toEqual(HERE);
      expect(v.log.commands).toEqual([["hint", undefined]]);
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
            v.practice(asking);
            const got = await runTable(v, SAFETY, voiceOut);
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

describe("words over her spoken line", () => {
  it(
    "are never practice words or answers: they reach the brain flagged, and a stop still stops",
    async () => {
      const v = await rig();
      v.practice("did-it-work");
      v.at(T0 - 2000);
      const chunk = v.nextChunk();
      v.controller.sayPracticeLine(PRACTICE_LINES.cannotCheck);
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
    "is spoken once per new line, as outside text; repeated, empty, muted or locked, it is not",
    async () => {
      let locked = false;
      const v = await rig({ deps: { isScreenLocked: () => locked } });
      const speaker = v.controller.speaker();
      if (!speaker) throw new Error("expected a speaker");
      const said = vi.spyOn(speaker, "say");
      const speak = practiceLineSpeaker((line) => v.controller.sayPracticeLine(line));
      const card = (sessionId: string, say?: string) => ({
        sessionId,
        practice: {
          lessonId: "lesson-1",
          name: "Export the hero",
          ...(say === undefined ? {} : { say }),
        },
      });
      const line = PRACTICE_LINES.passed("hero.fbx", "Exports");

      speak(card("s1", line));
      speak(card("s1", line));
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
      expect(said.mock.calls.at(-1)).toEqual([PRACTICE_LINES.saidYes, { outsideText: true }]);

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
    expect(deps).toContain('remote.call<{ acted?: unknown } | null>("lessons.command", {');
    expect(src).toContain(
      "const speakPracticeLine = practiceLineSpeaker((line) => voice.sayPracticeLine(line));",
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
    expect(src).not.toMatch(/new PracticeRuns\(/);
  });
});
