/**
 * Phase 8B-2 on the desktop. Where she runs in this process, the voice reads the same fast memory
 * her daemon keeps: "make that fifteen" changes the timer she just set without the brain, and it
 * meets the lock screen and a waiting approval as the explicit change would. His turns to the
 * brain clear the memory. Attached, the desktop holds no memory and her daemon decides.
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
  parseFastVoiceCommand,
  TIMER_RANGE_WORDS,
  UNCLEAR_CORRECTION_REPLY,
  type FastVoiceCommandResult,
} from "../src/core/fastVoiceCommands.ts";
import type { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import { AttachedDaemonClient } from "../src/daemon/attachedClient.ts";
import type { DaemonIpcEvent } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createHearingTimeline, type HearingTimeline } from "../src/main/hearingTimeline.ts";
import {
  createVoiceController,
  forwardedCuePlayer,
  type VoiceControllerDeps,
} from "../src/main/voiceControl.ts";
import type { VoiceEvent } from "../src/shared/ipc.ts";
import { resetElectronBus, type IpcMainHandler } from "./helpers/electronStandIn.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
});

const MINUTE = 60_000;
const SET_PASTA = "set a 10 minute timer for pasta";
const FIFTEEN = "make that fifteen";
const EXPLICIT_FIFTEEN = "change my timer to 15 minutes";
const CHANGED_TO_15 = "Changed the pasta timer to 15 minutes.";
const LOCKED = "Cannot use timers while the screen is locked.";
/** Words that go to the brain: no fast command reads them. */
const FOR_THE_BRAIN = "tell me more about the second option";

type Heard = Extract<VoiceEvent, { type: "heard" }>;

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  return dir;
}

interface ListenerInternal {
  warm: () => Promise<void>;
  options: { onUtterance: (text: string) => void };
}

interface ListeningVoice {
  hearing: HearingTimeline;
  /** Every fast command answered here, in order. */
  fastResults: FastVoiceCommandResult[];
  /**
   * Says his words and resolves with what she heard once they are routed. Every route ends by
   * telling the window what was heard (`noReply` when answered here), after which it does
   * nothing more that this file reads.
   */
  say(words: string): Promise<Heard>;
}

/** A listening desktop voice; `deps` says where his words may go. */
async function listeningVoice(
  deps: Pick<VoiceControllerDeps, "brain"> & Partial<VoiceControllerDeps>,
): Promise<ListeningVoice> {
  const dir = await tempDir("astra-fast-edits-voice-");
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  await config.update({
    handsOff: false,
    voice: { ...config.value.voice, needsName: false, alwaysListening: false, speak: "never" },
  });
  const hearing = createHearingTimeline();
  const fastResults: FastVoiceCommandResult[] = [];
  let routed: ((heard: Heard) => void) | null = null;
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    sendToWindow: (channel, payload) => {
      const event = payload as VoiceEvent | undefined;
      if (channel !== "voice:event" || event?.type !== "heard") return;
      const done = routed;
      routed = null;
      done?.(event);
    },
    // The real binder probes the screen through a helper; nothing here points at anything.
    spatialBinder: { capture: async () => null } as unknown as SpatialContextBinder,
    interruptBrain: () => undefined,
    rebuildTrayMenu: () => undefined,
    hearing,
    fastVoice: { onResult: (result) => fastResults.push(result) },
    createBackendOverride: () => ({
      label: "mock-voice",
      supports: () => true,
      warm: async () => undefined,
      synthesize: async () => ({ samples: new Float32Array(2400), sampleRate: 24_000 }),
      rest: async () => undefined,
      dispose: async () => undefined,
    }),
    ...deps,
  });
  cleanups.push(() => controller.dispose());
  await controller.createVoice();
  const listener = controller.listener() as unknown as ListenerInternal;
  listener.warm = async () => undefined;
  controller.setListening(true);
  expect(controller.listening()).toBe(true);
  return {
    hearing,
    fastResults,
    say: (words) => {
      const heard = new Promise<Heard>((resolve) => {
        routed = resolve;
      });
      listener.options.onUtterance(words);
      return heard;
    },
  };
}

interface EmbeddedVoice extends ListeningVoice {
  timers: FastVoiceTimerManager;
  followUps: FastFollowUps;
  /** What his words handed the brain, in order. */
  brainCalls: string[];
}

/**
 * She runs in this process: the voice is given her daemon's timers and fast memory. `more`: any
 * other deps, as index.ts passes them.
 */
async function embeddedVoice(
  gates: { locked?: () => boolean; pendingApproval?: () => boolean; dryRun?: () => boolean } = {},
  more: Partial<VoiceControllerDeps> = {},
): Promise<EmbeddedVoice> {
  const dir = await tempDir("astra-fast-edits-timers-");
  const timers = new FastVoiceTimerManager({ file: join(dir, "voice-timers.json") });
  // Runs before the folder goes (cleanups run last-in first-out).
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
    isDryRunMode: () => gates.dryRun?.() === true,
    interrupt: () => undefined,
    standingPolicy: () => ({ workspace: dir, handsOff: false }),
  } as unknown as Brain;
  const voice = await listeningVoice({
    brain: () => brain,
    // As index.ts wires her in-process daemon's.
    fastVoiceTimers: () => timers,
    fastFollowUps: () => followUps,
    ...(gates.locked ? { isScreenLocked: gates.locked } : {}),
    ...(gates.pendingApproval ? { hasPendingApproval: gates.pendingApproval } : {}),
    ...more,
  });
  return { ...voice, timers, followUps, brainCalls };
}

/** Sets the pasta timer by voice and returns its id, now bound. */
async function setPasta(v: EmbeddedVoice): Promise<string> {
  expect(await v.say(SET_PASTA)).toEqual({ type: "heard", text: SET_PASTA, noReply: true });
  const [pasta] = v.timers.listActive();
  if (!pasta) throw new Error(`expected "${SET_PASTA}" to set a timer`);
  expect(v.followUps.binding()?.timerId).toBe(pasta.id);
  return pasta.id;
}

const durations = (timers: FastVoiceTimerManager): [string, number][] =>
  timers.listActive().map((timer) => [timer.id, timer.durationMs]);

describe("embedded, the desktop voice reads her daemon's fast memory", () => {
  it(
    "embedded: make that fifteen is answered here",
    async () => {
      const v = await embeddedVoice();
      const pasta = await setPasta(v);
      expect(parseFastVoiceCommand(FIFTEEN)).toBeNull();

      expect(await v.say(FIFTEEN)).toEqual({ type: "heard", text: FIFTEEN, noReply: true });

      expect(v.hearing.latest()?.route).toBe("fast");
      expect(v.fastResults.at(-1)).toMatchObject({ matched: true, ok: true, reply: CHANGED_TO_15 });
      expect(durations(v.timers)).toEqual([[pasta, 15 * MINUTE]]);
      expect(v.brainCalls).toEqual([]);
    },
    testLimit(20_000),
  );

  it(
    "locked: the bound form is swallowed like the explicit one",
    async () => {
      let locked = false;
      const v = await embeddedVoice({ locked: () => locked });
      const pasta = await setPasta(v);
      const answered = v.fastResults.length;
      locked = true;

      for (const words of [EXPLICIT_FIFTEEN, FIFTEEN]) {
        expect(await v.say(words)).toEqual({ type: "heard", text: words, noReply: true });
        expect(v.hearing.latest()?.route).toBe("fast");
      }

      // No reply: the gate answers before the fast path runs, so nothing is said either way.
      expect(v.fastResults).toHaveLength(answered);
      expect(durations(v.timers)).toEqual([[pasta, 10 * MINUTE]]);
      expect(v.brainCalls).toEqual([]);
      // The binding is as it was: unlocked, the same words carry out.
      expect(v.followUps.binding()?.timerId).toBe(pasta);
      locked = false;
      await v.say(FIFTEEN);
      expect(durations(v.timers)).toEqual([[pasta, 15 * MINUTE]]);
    },
    testLimit(20_000),
  );

  it(
    "approval pending: the bound form is swallowed like the explicit one",
    async () => {
      let pending = false;
      const v = await embeddedVoice({ pendingApproval: () => pending });
      const pasta = await setPasta(v);
      const answered = v.fastResults.length;
      pending = true;

      for (const words of [EXPLICIT_FIFTEEN, FIFTEEN]) {
        expect(await v.say(words)).toEqual({ type: "heard", text: words, noReply: true });
        expect(v.hearing.latest()?.route).toBe("fast");
      }

      expect(v.fastResults).toHaveLength(answered);
      expect(durations(v.timers)).toEqual([[pasta, 10 * MINUTE]]);
      expect(v.brainCalls).toEqual([]);
      expect(v.followUps.binding()?.timerId).toBe(pasta);
      pending = false;
      await v.say(FIFTEEN);
      expect(durations(v.timers)).toEqual([[pasta, 15 * MINUTE]]);
    },
    testLimit(20_000),
  );

  it(
    "a spoken turn to the brain clears the memory, a dry run does not",
    async () => {
      let dryRun = false;
      const v = await embeddedVoice({ dryRun: () => dryRun });
      const pasta = await setPasta(v);

      dryRun = true;
      expect(await v.say(FOR_THE_BRAIN)).toEqual({ type: "heard", text: FOR_THE_BRAIN });
      expect(v.brainCalls).toEqual([FOR_THE_BRAIN]);
      expect(v.followUps.binding()?.timerId).toBe(pasta);

      dryRun = false;
      expect(await v.say(FOR_THE_BRAIN)).toEqual({ type: "heard", text: FOR_THE_BRAIN });
      expect(v.brainCalls).toEqual([FOR_THE_BRAIN, FOR_THE_BRAIN]);
      expect(v.followUps.isLive()).toBe(false);

      // Nothing is bound now, so the bare follow-up is his words to the brain.
      expect(await v.say(FIFTEEN)).toEqual({ type: "heard", text: FIFTEEN });
      expect(v.hearing.latest()?.route).toBe("voice");
      expect(v.brainCalls.at(-1)).toBe(FIFTEEN);
      expect(durations(v.timers)).toEqual([[pasta, 10 * MINUTE]]);
    },
    testLimit(20_000),
  );

  it(
    "a typed window message clears the memory",
    async () => {
      const bus = resetElectronBus();
      const { registerDesktopIpc } = await import("../src/main/desktopIpc.ts");
      const dir = await tempDir("astra-fast-edits-typed-");
      const config = new ConfigStore(join(dir, "config.json"));
      await config.load();
      const followUps = new FastFollowUps();
      followUps.bind({
        timerId: "tmr-pasta",
        label: "pasta",
        action: "set",
        durationMs: 10 * MINUTE,
        unit: "m",
      });
      let dryRun = false;
      const typed: string[] = [];
      const brain = {
        send: (text: string) => {
          typed.push(text);
        },
        isDryRunMode: () => dryRun,
      } as unknown as Brain;
      registerDesktopIpc({
        config,
        fromMainWindow: () => true,
        appState: () => ({}) as never,
        sendPresence: () => undefined,
        resetTyped: () => undefined,
        noteTyped: () => undefined,
        brain: () => brain,
        archive: () => null,
        voice: {} as never,
        interruptBrain: () => undefined,
        resizeWindow: () => undefined,
        openSettings: () => undefined,
        importModel: async () => undefined,
        // As index.ts wires her in-process daemon's.
        clearFastFollowUps: () => followUps.clear(),
      });
      const [send] = bus.onHandlers.get("chat:send") ?? [];
      if (!send) throw new Error("chat:send is not registered");
      const fromWindow = { sender: {} } as unknown as Parameters<IpcMainHandler>[0];

      // A preview is not a turn of his: the memory stays.
      dryRun = true;
      send(fromWindow, "what should I cook tonight");
      expect(typed).toEqual(["what should I cook tonight"]);
      expect(followUps.binding()?.label).toBe("pasta");

      dryRun = false;
      send(fromWindow, "what should I cook tonight");
      expect(typed).toHaveLength(2);
      expect(followUps.isLive()).toBe(false);
    },
    testLimit(20_000),
  );
});

/** Words this desktop forwarded to her daemon, and what came back. */
interface Forwarded {
  text: string;
  /** Everything the daemon streamed back for these words. */
  events: DaemonIpcEvent[];
  /** The cues this desktop played from that stream, as index.ts plays them. */
  played: VoiceEvent[];
  answer: Promise<{ reply: string }>;
}

interface AttachedDesktop {
  voice: ListeningVoice;
  daemon: AstraDaemon;
  timers: FastVoiceTimerManager;
  followUps: FastFollowUps;
  /** Every model request her daemon made: a turn that reached her brain. */
  modelRequests: string[];
  forwarded: Forwarded[];
  /** Locks or unlocks this PC, and tells her daemon as index.ts does while attached. */
  setPcLocked(locked: boolean): Promise<void>;
  /** Whether an approval waits for his answer on this PC. */
  setPendingApproval(pending: boolean): void;
  /** The reply to the `index`-th forwarded utterance. */
  answerTo(index: number): Promise<string>;
  /** Resolves once the daemon has taken every fast-memory clear this desktop sent it so far. */
  cleared(): Promise<void>;
}

/**
 * A desktop attached to her daemon, which runs on its own loopback socket in a temp home. The
 * desktop holds no memory (index.ts: `daemon` is null while attached), and its `onSpokenSend`
 * forwards his words through the real attached client, playing the streamed cues with the
 * player index.ts uses. It has no hands-off hook of its own, so "hands off" is forwarded too.
 */
async function attachedDesktop(): Promise<AttachedDesktop> {
  const root = await tempDir("astra-fast-edits-attached-");
  const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
  process.env["ASTRA_NAVI_DATA_DIR"] = join(root, "data");
  cleanups.push(() => {
    if (prevDataDir === undefined) Reflect.deleteProperty(process.env, "ASTRA_NAVI_DATA_DIR");
    else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  });
  const socketPath = join(root, "daemon.sock");
  const tokenFile = join(root, "daemon.token");
  const modelRequests: string[] = [];
  const daemon = new AstraDaemon({
    dataDirOverride: join(root, "data"),
    workspaceDirOverride: join(root, "workspace"),
    cacheDirOverride: join(root, "cache"),
    socketPath,
    tokenFile,
    skipBackgroundTimers: true,
    encryptionPassphrase: "fast-edits-voice-test-passphrase",
    // A model request is a turn that reached her brain; only words no fast command took make one.
    fetchImpl: async (_input, init) => {
      modelRequests.push(typeof init?.body === "string" ? init.body : "");
      return new Response("no model in this test", { status: 503 });
    },
  });
  // Stopping the daemon flushes its voice timers before the temp home goes.
  cleanups.push(() => daemon.stop());
  await daemon.start();
  // Her brain asks the loopback model above, so a turn that reaches it ends there, offline.
  await daemon.getConfigStore().update({
    inference: {
      provider: "openai-compatible",
      preset: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "test-model",
      apiKey: "",
    },
  });
  await daemon.getEngine()?.setInferenceBackend(daemon.getConfigStore().value.inference);
  daemon.syncRoutingAndOfflineFromConfig();
  const timers = daemon.getFastVoiceTimers();
  const followUps = daemon.getFastFollowUps();
  if (!timers || !followUps) throw new Error("expected the daemon's timers and fast memory");

  // The desktop's own client, as index.ts attaches it.
  const attached = new AttachedDaemonClient({ socketPath, tokenFile });
  cleanups.push(() => attached.detach());
  await attached.connectAndVerify();
  let pcLocked = false;
  let pendingApproval = false;
  const forwarded: Forwarded[] = [];
  const clears: Promise<unknown>[] = [];
  const voice = await listeningVoice({
    brain: () => null,
    isAttachedToDaemon: () => true,
    fastVoiceTimers: () => null,
    fastFollowUps: () => null,
    isScreenLocked: () => pcLocked,
    hasPendingApproval: () => pendingApproval,
    // As index.ts asks her daemon to stop its task when "stop" is carried out here.
    stopAttachedTask: (actionCtx) =>
      attached.actMissionInbox(
        { action: "stop" },
        actionCtx.source ? { source: actionCtx.source } : {},
      ),
    // As index.ts tells her daemon that a fast command was carried out here.
    clearAttachedFollowUps: () => {
      const call = attached.clearFollowUps();
      call.catch(() => undefined);
      clears.push(call);
    },
    // As index.ts sends his spoken words to the daemon while attached.
    onSpokenSend: (text, options) => {
      const events: DaemonIpcEvent[] = [];
      const played: VoiceEvent[] = [];
      const playCue = forwardedCuePlayer(
        () => pcLocked,
        (cue) => played.push(cue),
      );
      const answer = attached.sendChat(
        { text, spoken: options.spoken, ...(options.dryRun ? { dryRun: true } : {}) },
        (ev) => {
          events.push(ev);
          playCue(ev);
        },
      );
      answer.catch(() => undefined);
      forwarded.push({ text, events, played, answer });
    },
  });
  return {
    voice,
    daemon,
    timers,
    followUps,
    modelRequests,
    forwarded,
    setPcLocked: async (locked) => {
      pcLocked = locked;
      await attached.call("screenLock.set", { locked });
    },
    setPendingApproval: (pending) => {
      pendingApproval = pending;
    },
    answerTo: async (index) => {
      const sent = forwarded[index];
      if (!sent) throw new Error(`expected utterance ${index} to reach the daemon`);
      return (await sent.answer).reply;
    },
    cleared: async () => {
      await Promise.all(clears);
    },
  };
}

/** Waits until her daemon is done with forwarded words, however their turn ended. */
async function settled(sent: Forwarded | undefined): Promise<void> {
  if (!sent) throw new Error("expected the words to reach her daemon");
  await sent.answer.then(
    () => undefined,
    () => undefined,
  );
}

/** The earcons a forwarded utterance's stream carried, in order. */
const streamedEarcons = (sent: Forwarded | undefined): (string | undefined)[] =>
  (sent?.events ?? [])
    .filter((ev) => ev.event === "voice.audio")
    .map((ev) => (ev.params as { earcon?: string }).earcon);

describe("attached, the desktop holds no fast memory: her daemon reads its own", () => {
  it(
    "attached: the PC holds no memory and forwards the words",
    async () => {
      const forwarded: { text: string; options: unknown }[] = [];
      const v = await listeningVoice({
        brain: () => null,
        isAttachedToDaemon: () => true,
        // index.ts: `daemon` is null while attached, so both resolve to null.
        fastVoiceTimers: () => null,
        fastFollowUps: () => null,
        onSpokenSend: (text, options) => {
          forwarded.push({ text, options });
        },
      });

      expect(await v.say(FIFTEEN)).toEqual({ type: "heard", text: FIFTEEN });

      expect(forwarded).toEqual([{ text: FIFTEEN, options: { spoken: true, showsCards: true } }]);
      // No fast try here: the daemon makes the one try for these words (R9).
      expect(v.fastResults).toEqual([]);
    },
    testLimit(20_000),
  );

  it(
    "attached and locked: the PC forwards a bound edit, the daemon refuses it, and the PC plays no sound",
    async () => {
      const d = await attachedDesktop();
      const { voice: v, timers, followUps, forwarded } = d;

      // The set is the daemon's to carry out: the desktop forwards it, and plays its cue.
      expect(await v.say(SET_PASTA)).toEqual({ type: "heard", text: SET_PASTA });
      await d.answerTo(0);
      const [pasta] = timers.listActive();
      if (!pasta) throw new Error(`expected "${SET_PASTA}" to set a timer`);
      expect(followUps.binding()?.timerId).toBe(pasta.id);
      expect(streamedEarcons(forwarded[0])).toEqual(["timer_set"]);
      expect(forwarded[0]?.played).toHaveLength(1);

      await d.setPcLocked(true);

      // The explicit change is swallowed at the PC, silently: it never reaches the daemon.
      expect(await v.say(EXPLICIT_FIFTEEN)).toEqual({
        type: "heard",
        text: EXPLICIT_FIFTEEN,
        noReply: true,
      });
      expect(forwarded).toHaveLength(1);

      // The PC cannot read the bound form, so it forwards it; the daemon refuses it for the lock,
      // and the PC plays nothing of that refusal (R12): no sound, as for the explicit form.
      expect(await v.say(FIFTEEN)).toEqual({ type: "heard", text: FIFTEEN });
      expect(forwarded[1]?.text).toBe(FIFTEEN);
      expect(await d.answerTo(1)).toBe(LOCKED);
      expect(streamedEarcons(forwarded[1])).toEqual(["stopped"]);
      expect(
        forwarded[1]?.events.filter((ev) => ev.event === "text").map((ev) => ev.params),
      ).toEqual([{ delta: LOCKED }]);
      expect(forwarded[1]?.played).toEqual([]);
      expect(timers.listActive().map((t) => [t.id, t.durationMs])).toEqual([
        [pasta.id, 10 * MINUTE],
      ]);
      expect(followUps.binding()?.timerId).toBe(pasta.id);
      expect(d.modelRequests).toEqual([]);

      // Unlocked, the same words carry out, with their cue: the lock was the only reason.
      await d.setPcLocked(false);
      expect(await v.say(FIFTEEN)).toEqual({ type: "heard", text: FIFTEEN });
      expect(await d.answerTo(2)).toBe(CHANGED_TO_15);
      expect(forwarded[2]?.played).toHaveLength(1);
      expect(timers.listActive().map((t) => [t.id, t.durationMs])).toEqual([
        [pasta.id, 15 * MINUTE],
      ]);
      expect(d.modelRequests).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    "attached and locked: a forwarded command allowed on a locked screen still plays its cue, the same one",
    async () => {
      const d = await attachedDesktop();
      await d.setPcLocked(true);

      // "Hands off" is allowed on a locked screen. This desktop has no hands-off hook of its
      // own, so the daemon carries it out, with the "stopped" cue its lock refusal also uses.
      expect(await d.voice.say("hands off")).toEqual({ type: "heard", text: "hands off" });
      expect(await d.answerTo(0)).toBe("Hands-off mode enabled.");
      expect(d.daemon.getConfigStore().value.handsOff).toBe(true);
      const [sent] = d.forwarded;
      expect(streamedEarcons(sent)).toEqual(["stopped"]);
      // Played once its reply showed it was no refusal, decoded as index.ts always did.
      const audio = sent?.events.find((ev) => ev.event === "voice.audio")?.params as
        { pcm16le: string; sampleRate: number } | undefined;
      if (!audio) throw new Error("expected the daemon to stream the cue");
      expect(sent?.played).toEqual([
        expect.objectContaining({ type: "audio", sampleRate: audio.sampleRate, isFiller: true }),
      ]);
      const [cue] = sent?.played ?? [];
      expect(cue?.type === "audio" ? cue.samples.length : -1).toBe(
        Buffer.from(audio.pcm16le, "base64").byteLength / 2,
      );
      expect(d.modelRequests).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    "attached: never mind drops her open question, so a name said after it cancels nothing",
    async () => {
      const d = await attachedDesktop();
      const { voice: v, timers, followUps, forwarded } = d;
      timers.setTimer(10 * MINUTE, "pasta");
      timers.setTimer(20 * MINUTE, "tea");
      const before = timers.listActive();

      expect(await v.say("cancel the timer")).toEqual({ type: "heard", text: "cancel the timer" });
      expect(await d.answerTo(0)).toBe(
        "2 timers are running: pasta and tea. Which one do you mean?",
      );
      expect(followUps.question()).not.toBeNull();

      // A stop is this desktop's to carry out: answered here, never forwarded as words.
      expect(await v.say("never mind")).toEqual({
        type: "heard",
        text: "never mind",
        noReply: true,
      });
      expect(forwarded).toHaveLength(1);
      await d.cleared();
      expect(followUps.isLive()).toBe(false);

      // Within the minute, "pasta" is no answer any more: it goes on as words, and no timer goes.
      expect(await v.say("pasta")).toEqual({ type: "heard", text: "pasta" });
      expect(forwarded[1]?.text).toBe("pasta");
      await settled(forwarded[1]);
      expect(timers.listActive()).toEqual(before);
      expect(d.modelRequests.some((body) => body.includes("pasta"))).toBe(true);
    },
    testLimit(30_000),
  );

  it(
    "attached: a stop said here drops the binding, on a locked PC and with an approval waiting too",
    async () => {
      const d = await attachedDesktop();
      const { voice: v, timers, followUps, forwarded } = d;
      expect(await v.say(SET_PASTA)).toEqual({ type: "heard", text: SET_PASTA });
      await d.answerTo(0);
      const [pasta] = timers.listActive();
      if (!pasta) throw new Error(`expected "${SET_PASTA}" to set a timer`);
      expect(followUps.binding()?.timerId).toBe(pasta.id);

      expect(await v.say("stop")).toEqual({ type: "heard", text: "stop", noReply: true });
      await d.cleared();
      expect(followUps.isLive()).toBe(false);
      // So the bare edit after it is words for the brain, and the timer stays as it was.
      expect(await v.say(FIFTEEN)).toEqual({ type: "heard", text: FIFTEEN });
      expect(forwarded[1]?.text).toBe(FIFTEEN);
      await settled(forwarded[1]);
      expect(timers.listActive().map((t) => [t.id, t.durationMs])).toEqual([
        [pasta.id, 10 * MINUTE],
      ]);
      expect(d.modelRequests.some((body) => body.includes(FIFTEEN))).toBe(true);

      // On a locked PC, or with an approval waiting, the desktop asks her daemon to stop nothing
      // and interrupts no turn there; the stop still ends what her fast memory held.
      const binding = {
        timerId: pasta.id,
        label: "pasta",
        action: "set" as const,
        durationMs: 10 * MINUTE,
        unit: "m" as const,
      };
      await d.setPcLocked(true);
      followUps.bind(binding);
      expect(await v.say("stop")).toEqual({ type: "heard", text: "stop", noReply: true });
      await d.cleared();
      expect(followUps.isLive()).toBe(false);
      await d.setPcLocked(false);

      d.setPendingApproval(true);
      followUps.bind(binding);
      expect(await v.say("never mind")).toEqual({
        type: "heard",
        text: "never mind",
        noReply: true,
      });
      await d.cleared();
      expect(followUps.isLive()).toBe(false);
      expect(forwarded).toHaveLength(2);
    },
    testLimit(30_000),
  );
});

// G16 (agreed on the board): 8B-2's fast path sends self-repair nothing. A failed bound edit is
// his words not fitting, not a part of hers breaking.
describe("embedded, a failed bound edit sends her self-repair no hint", () => {
  it(
    'unclear, out of range, gone and an unclear "which one?" answer hint nothing',
    async () => {
      const onRepairHint = vi.fn();
      const v = await embeddedVoice({}, { onRepairHint });
      /** Says his words, which the fast path answers here, and returns her reply. */
      const reply = async (words: string): Promise<string> => {
        const answered = v.fastResults.length;
        expect(await v.say(words)).toEqual({ type: "heard", text: words, noReply: true });
        expect(v.fastResults, words).toHaveLength(answered + 1);
        const result = v.fastResults.at(-1);
        return result?.matched === true ? result.reply : "";
      };
      const PASTA_GONE = "The pasta timer isn't running any more.";
      const pasta = await setPasta(v);

      expect(await reply("make that 900")).toBe(UNCLEAR_CORRECTION_REPLY);
      expect(await reply("make that 30 hours")).toBe(
        `${TIMER_RANGE_WORDS}, so I left your timers as they were.`,
      );
      expect(v.followUps.binding()?.timerId).toBe(pasta);
      // Cancelled where no fast command saw it, so the binding still names it.
      v.timers.cancelTimersById([pasta]);
      expect(await reply("make that 45")).toBe(PASTA_GONE);
      expect(v.followUps.isLive()).toBe(false);

      await reply("set a 5 minute timer for pasta");
      await reply("set a 10 minute timer for pasta");
      await reply("set a 20 minute timer for tea");
      const [first] = v.timers.listActive();
      if (!first) throw new Error("expected three timers");
      expect(await reply("add 5 minutes to the timer")).toMatch(/^3 timers are running: .+Which/);
      // "Pasta" fits two of them, so she asks again among those.
      expect(await reply("pasta")).toMatch(/^2 timers are running: pasta with .+ and pasta with/);
      v.timers.cancelTimersById([first.id]);
      expect(await reply("the first one")).toBe(PASTA_GONE);

      expect(v.timers.listActive().map((t) => [t.label, t.durationMs])).toEqual([
        ["pasta", 10 * MINUTE],
        ["tea", 20 * MINUTE],
      ]);
      expect(v.brainCalls).toEqual([]);
      expect(onRepairHint).not.toHaveBeenCalled();
    },
    testLimit(20_000),
  );
});
