/**
 * Phase 8B-2 over her daemon's real socket: the daemon keeps one fast memory beside its voice
 * timers, so "make that fifteen" changes the timer she just set whichever route set it, and every
 * turn he hands to the brain clears it. The model is a fake loopback endpoint.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Brain } from "../src/core/brain.ts";
import {
  createDaemonCommandHandlers,
  type CrossDeviceCommandContext,
} from "../src/core/crossDevice.ts";
import type { FastFollowUps } from "../src/core/fastFollowUps.ts";
import {
  parseFastVoiceCommand,
  TIMER_RANGE_WORDS,
  UNCLEAR_CORRECTION_REPLY,
  type ActiveVoiceTimer,
  type FastVoiceTimerManager,
} from "../src/core/fastVoiceCommands.ts";
import { INTERRUPTION_MARK } from "../src/core/interruptionRecord.ts";
import type { ReachDeps } from "../src/core/reach.ts";
import { RepairSupervisor } from "../src/core/selfRepair/supervisor.ts";
import { SpatialContextBinder, type SpatialContext } from "../src/core/spatialBinding.ts";
import type { PairedDevice } from "../src/core/station.ts";
import type { ChatSendResult } from "../src/daemon/handlers/chatHoldHandlers.ts";
import type { VoiceAudioController } from "../src/daemon/handlers/voiceAudioHandlers.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon, type AstraDaemonOptions } from "../src/daemon/runtime.ts";
import type { BrainEvent, HoldEnd } from "../src/shared/ipc.ts";
import { testLimit } from "./helpers/testLimit.ts";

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
const CHANGED_TO_15 = "Changed the pasta timer to 15 minutes.";
const LOCKED = "Cannot use timers while the screen is locked.";
const SHORTER = "make it shorter";
const ASKED = "USER-HOLD list my notes";
const NEUTRAL_REPLY = "[[neutral]] Which folder do you mean, Captain?";
const HELD: BrainEvent = { type: "hold", state: "held" };
const settled = (how: HoldEnd): BrainEvent => ({ type: "hold", state: "settled", how });

/**
 * A call left running while the test goes on. It is awaited later; should the test fail first,
 * closing the client rejects it, and that is not reported as a second, unhandled failure.
 */
function inFlight<T>(call: Promise<T>): Promise<T> {
  call.catch(() => undefined);
  return call;
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  return dir;
}

/** The text of the last user message in an OpenAI-style request body. */
function lastUserText(body: string): string {
  try {
    const parsed = JSON.parse(body) as { messages?: { role?: string; content?: unknown }[] };
    const users = (parsed.messages ?? []).filter((m) => m.role === "user");
    const content = users[users.length - 1]?.content ?? "";
    return typeof content === "string" ? content : JSON.stringify(content);
  } catch {
    return "";
  }
}

function sse(text: string): Response {
  const chunk = JSON.stringify({ choices: [{ delta: { content: text } }] });
  return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

interface Rig {
  daemon: AstraDaemon;
  timers: FastVoiceTimerManager;
  followUps: FastFollowUps;
  /** A client on the daemon's socket, subscribed to what her brain says. */
  client: DaemonIpcClient;
  /** Every `brain:event` the client heard, in order. */
  heard: BrainEvent[];
  /** The last user message of every streamed model request, in order. */
  streamed: string[];
  /** The first streamed request whose last user message carries `fragment`, once it is made. */
  requestWith(fragment: string): Promise<string>;
  send(params: Record<string, unknown>): Promise<ChatSendResult>;
}

/**
 * A daemon on its own socket, in its own temp home, whose model holds a request carrying
 * "USER-HOLD" until it is stopped. An edit turn's request quotes the held request in its record,
 * so one that carries the record's mark is answered at once, as is every other request.
 * `selfRepair`, when given, builds the daemon with her self-repair host, as the app does.
 */
async function startDaemon(extra: Pick<AstraDaemonOptions, "selfRepair"> = {}): Promise<Rig> {
  const root = await tempDir("astra-fast-edits-");
  const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
  process.env["ASTRA_NAVI_DATA_DIR"] = join(root, "data");
  cleanups.push(() => {
    if (prevDataDir === undefined) Reflect.deleteProperty(process.env, "ASTRA_NAVI_DATA_DIR");
    else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  });
  const socketPath = join(root, "daemon.sock");
  const tokenFile = join(root, "daemon.token");
  const streamed: string[] = [];
  const waiters = new Set<{ fragment: string; found(user: string): void }>();
  const daemon = new AstraDaemon({
    dataDirOverride: join(root, "data"),
    workspaceDirOverride: join(root, "workspace"),
    cacheDirOverride: join(root, "cache"),
    socketPath,
    tokenFile,
    skipBackgroundTimers: true,
    encryptionPassphrase: "fast-edits-test-passphrase",
    ...extra,
    fetchImpl: async (_input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (body.includes('"stream":false')) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const user = lastUserText(body);
      streamed.push(user);
      for (const waiter of [...waiters]) {
        if (!user.includes(waiter.fragment)) continue;
        waiters.delete(waiter);
        waiter.found(user);
      }
      if (user.includes("USER-HOLD") && !user.includes(INTERRUPTION_MARK)) {
        await new Promise<void>((_resolve, reject) => {
          const stopped = (): void =>
            reject(new DOMException("The turn was stopped.", "AbortError"));
          if (init?.signal?.aborted) stopped();
          else init?.signal?.addEventListener("abort", stopped, { once: true });
        });
      }
      return sse(NEUTRAL_REPLY);
    },
  });
  // Stopping the daemon flushes its voice timers before the temp home goes.
  cleanups.push(() => daemon.stop());
  await daemon.start();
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
  // Ends a turn still held when the test finishes.
  cleanups.push(() => daemon.getBrain()?.interrupt());

  const timers = daemon.getFastVoiceTimers();
  const followUps = daemon.getFastFollowUps();
  if (!timers || !followUps) throw new Error("expected the daemon's voice timers and fast memory");

  const client = new DaemonIpcClient({ socketPath, tokenFile });
  const heard: BrainEvent[] = [];
  client.onEvent((ev) => {
    if (ev.requestId === undefined && ev.event === "brain:event") {
      heard.push(ev.params as BrainEvent);
    }
  });
  await client.connect();
  await client.call("events.subscribe");
  cleanups.push(() => client.close());

  return {
    daemon,
    timers,
    followUps,
    client,
    heard,
    streamed,
    requestWith: (fragment) => {
      const made = streamed.find((user) => user.includes(fragment));
      if (made !== undefined) return Promise.resolve(made);
      return new Promise((found) => waiters.add({ fragment, found }));
    },
    send: async (params) => (await client.call("chat.send", params)) as ChatSendResult,
  };
}

const holds = (heard: readonly BrainEvent[]): BrainEvent[] =>
  heard.filter((event) => event.type === "hold");

const named = (r: Rig, label: string): ActiveVoiceTimer | undefined =>
  r.timers.listActive().find((timer) => timer.label === label);

/** Sets a timer by the daemon's fast path, as the route `source` would. */
async function setTimer(
  r: Rig,
  utterance: string,
  source: "voice" | "phone" = "voice",
): Promise<ActiveVoiceTimer> {
  expect(await r.daemon.handleFastVoiceUtterance(utterance, { source })).toMatchObject({
    matched: true,
    ok: true,
  });
  const timer = r.timers.listActive().at(-1);
  if (!timer) throw new Error(`expected "${utterance}" to set a timer`);
  expect(r.followUps.binding()?.timerId).toBe(timer.id);
  return timer;
}

/**
 * Her answer to his words is running, and held: he has started talking over her. Then the pasta
 * timer is set by the daemon's fast path, which leaves the hold open.
 */
async function heldWithPastaTimer(r: Rig): Promise<{ asked: Promise<unknown> }> {
  const asked = inFlight(r.client.call("chat.send", { text: ASKED, spoken: true }));
  // Before her brain has started the turn, there is nothing to hold.
  await r.requestWith(ASKED);
  expect(await r.client.call("chat.hold")).toEqual({ result: "held" });
  await setTimer(r, SET_PASTA);
  expect(r.daemon.getBrain()?.isHeldForWords()).toBe(true);
  return { asked };
}

/** What the pointer rested on, as the desktop sends it. */
const POINTED: SpatialContext = {
  coordinates: { x: 40, y: 60 },
  x: 40,
  y: 60,
  window: { id: "w1", app: "Files", title: "Projects" },
  element: { role: "list item", name: "Invoices" },
  platform: "linux",
  capturedAtMs: 1_000,
  stale: false,
  degraded: false,
  promptContext: "",
  summary: "",
};

/** A paired phone; the daemon's phone-message entry reads only its name. */
const PHONE: PairedDevice = {
  id: "phone-1",
  name: "Pocket",
  pairedAt: new Date(0).toISOString(),
  lastSeenAt: null,
};

/**
 * A message typed or spoken on the phone that no fast command took, handed to the brain through
 * the daemon's own `onAwayMessage`: the station's push-to-talk, voice-stream and typed turns end
 * there (its command route's "chat" is the next test's).
 */
function phoneMessage(daemon: AstraDaemon, text: string): boolean {
  const reach = daemon.getReach();
  if (!reach) throw new Error("expected the daemon's Reach");
  const { deps } = reach as unknown as { deps: Pick<ReachDeps, "onAwayMessage"> };
  return deps.onAwayMessage(text, PHONE);
}

describe("the daemon holds one fast memory for every route", () => {
  it(
    "a phone timer is edited at the PC inside the window",
    async () => {
      const r = await startDaemon();
      const pasta = await setTimer(r, SET_PASTA, "phone");

      const said = await r.send({ text: FIFTEEN, spoken: true });

      expect(said).toEqual({ ok: true, taskId: "default", reply: CHANGED_TO_15 });
      expect(r.timers.listActive().map((t) => [t.id, t.durationMs])).toEqual([
        [pasta.id, 15 * MINUTE],
      ]);
      expect(r.streamed).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    "attached words with a pointer element or the interruption prefix still bind",
    async () => {
      const r = await startDaemon();
      const pasta = await setTimer(r, SET_PASTA);
      // As the attached desktop decorates words no fast command of its own took (voiceControl).
      const pointer = new SpatialContextBinder().formatForPrompt(POINTED);
      expect(pointer).toContain("<pointed_element");
      const pointed = `${FIFTEEN}\n${pointer}`;
      const cutIn = `[Interrupted mid-sentence at word 4; user heard: "Here are your notes"]\nmake that twenty`;
      expect(parseFastVoiceCommand(pointed)).toBeNull();
      expect(parseFastVoiceCommand(cutIn)).toBeNull();

      expect(await r.send({ text: pointed, spoken: true })).toEqual({
        ok: true,
        taskId: "default",
        reply: CHANGED_TO_15,
      });
      expect(named(r, "pasta")?.durationMs).toBe(15 * MINUTE);
      expect(await r.send({ text: cutIn, spoken: true })).toEqual({
        ok: true,
        taskId: "default",
        reply: "Changed the pasta timer to 20 minutes.",
      });
      expect(r.timers.listActive().map((t) => [t.id, t.durationMs])).toEqual([
        [pasta.id, 20 * MINUTE],
      ]);
      expect(r.streamed).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    "held: a bound edit is a fast answer and releases answered-here",
    async () => {
      const r = await startDaemon();
      const { asked } = await heldWithPastaTimer(r);
      const requestsBefore = r.streamed.length;

      const said = await r.send({ text: FIFTEEN, spoken: true });

      expect(said).toEqual({ ok: true, taskId: "default", reply: CHANGED_TO_15 });
      expect(named(r, "pasta")?.durationMs).toBe(15 * MINUTE);
      // The hold's events are written to the socket before the call's answer.
      expect(holds(r.heard)).toEqual([HELD, settled("answered-here")]);
      expect(r.daemon.getBrain()?.isHeldForWords()).toBe(false);
      expect(r.streamed).toHaveLength(requestsBefore);
      // Answered here, so her held work goes on until it is stopped.
      await r.client.call("chat.interrupt");
      await expect(asked).resolves.toMatchObject({ ok: true });
    },
    testLimit(30_000),
  );

  it(
    "held: make it shorter is an edit of her work",
    async () => {
      expect(parseFastVoiceCommand(SHORTER)).toBeNull();
      const r = await startDaemon();
      const { asked } = await heldWithPastaTimer(r);

      const said = await r.send({ text: SHORTER, spoken: true });

      expect(said).toEqual({ ok: true, taskId: "default", reply: "", held: "edit" });
      const edit = await r.requestWith(INTERRUPTION_MARK);
      expect(edit).toContain(SHORTER);
      expect(edit).toContain(`request, as they said it: "${ASKED}"`);
      expect(named(r, "pasta")?.durationMs).toBe(10 * MINUTE);
      // His words went to her work: the memory no longer follows the timer.
      expect(r.followUps.isLive()).toBe(false);
      expect(holds(r.heard)).toEqual([HELD, settled("edit")]);
      await expect(asked).resolves.toMatchObject({ ok: true });
    },
    testLimit(30_000),
  );

  it(
    "held: a dry-run edit of her work leaves the memory",
    async () => {
      const r = await startDaemon();
      const { asked } = await heldWithPastaTimer(r);

      const said = await r.send({ text: SHORTER, spoken: true, dryRun: true });

      expect(said).toMatchObject({ ok: true, held: "edit" });
      await r.requestWith(INTERRUPTION_MARK);
      await expect(asked).resolves.toMatchObject({ ok: true });
      expect(r.followUps.binding()?.label).toBe("pasta");
      expect(await r.send({ text: FIFTEEN, spoken: true })).toEqual({
        ok: true,
        taskId: "default",
        reply: CHANGED_TO_15,
      });
    },
    testLimit(30_000),
  );

  it(
    "a typed chat.send clears the memory, a dry run does not",
    async () => {
      const r = await startDaemon();
      await setTimer(r, SET_PASTA);

      expect(await r.send({ text: "set the font to 12" })).toMatchObject({ ok: true });
      expect(r.followUps.isLive()).toBe(false);
      const after = await r.send({ text: FIFTEEN, spoken: true });
      expect(after.reply).not.toBe(CHANGED_TO_15);
      expect(r.streamed.at(-1)).toContain(FIFTEEN);
      expect(named(r, "pasta")?.durationMs).toBe(10 * MINUTE);

      // A dry run of the same typed turn leaves the memory as it was.
      await setTimer(r, "set a 10 minute timer for tea");
      expect(await r.send({ text: "set the font to 12", dryRun: true })).toMatchObject({
        ok: true,
        dryRun: true,
      });
      expect(r.followUps.binding()?.label).toBe("tea");
      expect(await r.send({ text: FIFTEEN, spoken: true })).toEqual({
        ok: true,
        taskId: "default",
        reply: "Changed the tea timer to 15 minutes.",
      });
      expect(named(r, "tea")?.durationMs).toBe(15 * MINUTE);
    },
    testLimit(30_000),
  );

  it(
    "a phone message to the brain clears the memory",
    async () => {
      const r = await startDaemon();
      await setTimer(r, SET_PASTA);
      const brain = r.daemon.getBrain();
      if (!brain) throw new Error("expected the daemon's brain");

      // In dry-run mode the phone turn is a preview, which leaves the memory.
      brain.setDryRunMode(true);
      expect(phoneMessage(r.daemon, "what is the weather like?")).toBe(true);
      await r.requestWith("what is the weather like?");
      await brain.whenIdle();
      expect(r.followUps.binding()?.label).toBe("pasta");
      brain.setDryRunMode(false);

      expect(phoneMessage(r.daemon, "what is on my calendar today?")).toBe(true);
      expect(r.followUps.isLive()).toBe(false);
      await r.requestWith("what is on my calendar today?");
      await brain.whenIdle();

      const said = await r.send({ text: FIFTEEN, spoken: true });
      expect(said.reply).not.toBe(CHANGED_TO_15);
      expect(r.streamed.at(-1)).toContain(FIFTEEN);
      expect(named(r, "pasta")?.durationMs).toBe(10 * MINUTE);
    },
    testLimit(30_000),
  );

  it(
    "a phone chat command to the brain clears the memory",
    async () => {
      const r = await startDaemon();
      await setTimer(r, SET_PASTA);
      const brain = r.daemon.getBrain();
      if (!brain) throw new Error("expected the daemon's brain");
      // The cross-device "chat" command the station's command route dispatches to.
      const chat = createDaemonCommandHandlers(r.daemon)["chat"];
      if (!chat) throw new Error("expected the daemon's chat command");
      const ctx: CrossDeviceCommandContext = {
        commandId: "command-1",
        command: "chat",
        deviceId: PHONE.id,
        deviceName: PHONE.name,
        policyContext: { workspace: join(tmpdir(), "unused-workspace") },
      };

      expect(await chat({ text: "what is on my calendar today?" }, ctx)).toMatchObject({
        accepted: true,
      });
      expect(r.followUps.isLive()).toBe(false);
      await r.requestWith("what is on my calendar today?");
      await brain.whenIdle();

      const said = await r.send({ text: FIFTEEN, spoken: true });
      expect(said.reply).not.toBe(CHANGED_TO_15);
      expect(named(r, "pasta")?.durationMs).toBe(10 * MINUTE);
    },
    testLimit(30_000),
  );

  it(
    "a queued job's turn does not clear it",
    async () => {
      const r = await startDaemon();
      await setTimer(r, SET_PASTA);

      // A job he queued earlier reaches the front of the queue: the queue started this turn.
      const reply = await r.daemon.runQueuedTask(
        "tidy my downloads folder",
        undefined,
        "job-1",
        undefined,
        "his",
      );

      expect(typeof reply).toBe("string");
      expect(r.streamed.at(-1)).toContain("tidy my downloads folder");
      expect(r.followUps.binding()?.label).toBe("pasta");
      expect(await r.send({ text: FIFTEEN, spoken: true })).toEqual({
        ok: true,
        taskId: "default",
        reply: CHANGED_TO_15,
      });
    },
    testLimit(30_000),
  );

  it(
    "a brain-started turn does not clear it",
    async () => {
      const r = await startDaemon();
      await setTimer(r, SET_PASTA);
      const brain = r.daemon.getBrain();
      if (!brain) throw new Error("expected the daemon's brain");

      // As a reminder firing is told: the brain's own proactive send, which Initiative's
      // delivery calls. Started here directly, so no gap or queue of Initiative's is waited on.
      brain.announce('A reminder is due: "stretch your legs"');
      await r.requestWith("stretch your legs");
      await brain.whenIdle();

      expect(r.followUps.binding()?.label).toBe("pasta");
      expect(await r.send({ text: FIFTEEN, spoken: true })).toEqual({
        ok: true,
        taskId: "default",
        reply: CHANGED_TO_15,
      });
      expect(named(r, "pasta")?.durationMs).toBe(15 * MINUTE);
    },
    testLimit(30_000),
  );

  it(
    "locked: the daemon treats a bound edit like the explicit one",
    async () => {
      const r = await startDaemon();
      await setTimer(r, SET_PASTA);
      r.daemon.setP6Locked(true);
      cleanups.push(() => r.daemon.setP6Locked(false));
      const say = (utterance: string, source: "voice" | "phone") =>
        r.daemon.handleFastVoiceUtterance(utterance, { source });

      // At the PC, the bound edit is refused as the explicit change is, and the binding stays.
      expect(await say(FIFTEEN, "voice")).toMatchObject({
        matched: true,
        ok: false,
        reply: LOCKED,
      });
      expect(named(r, "pasta")?.durationMs).toBe(10 * MINUTE);
      expect(r.followUps.binding()?.label).toBe("pasta");
      // From the phone, a timer is carried out on a locked PC (PR #36).
      expect(await say(FIFTEEN, "phone")).toMatchObject({
        matched: true,
        ok: true,
        reply: CHANGED_TO_15,
      });
      expect(named(r, "pasta")?.durationMs).toBe(15 * MINUTE);

      const explicit = "change my timer to 15 minutes";
      expect(await say(explicit, "voice")).toMatchObject({
        matched: true,
        ok: false,
        reply: LOCKED,
      });
      expect(await say(explicit, "phone")).toMatchObject({
        matched: true,
        ok: true,
        reply: CHANGED_TO_15,
      });
      expect(r.timers.listActive().map((t) => t.durationMs)).toEqual([15 * MINUTE]);
    },
    testLimit(30_000),
  );

  it(
    "one fast-path try per utterance: a hold that ends while the fast path reads hands the words on untried",
    async () => {
      const r = await startDaemon();
      const { asked } = await heldWithPastaTimer(r);
      const brain = r.daemon.getBrain();
      if (!brain) throw new Error("expected the daemon's brain");
      const tries = vi.spyOn(r.daemon, "handleFastVoiceUtterance");
      const realRead = r.followUps.read.bind(r.followUps);
      const read = vi.spyOn(r.followUps, "read").mockImplementationOnce((utterance, timers) => {
        // Another client stops her work while the fast path is still deciding.
        brain.interrupt();
        return realRead(utterance, timers);
      });

      const said = await r.send({ text: SHORTER, spoken: true });

      expect(tries).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(said).toMatchObject({ ok: true, taskId: "default" });
      expect(said).not.toHaveProperty("held");
      expect(r.streamed.at(-1)).toContain(SHORTER);
      // The queued path handed his words to the brain, which cleared the memory.
      expect(r.followUps.isLive()).toBe(false);
      expect(holds(r.heard)).toEqual([HELD, settled("aborted")]);
      await expect(asked).resolves.toMatchObject({ ok: true });
    },
    testLimit(30_000),
  );

  it(
    "an attached desktop's fast command clears the memory, except in dry-run mode",
    async () => {
      const r = await startDaemon();
      await setTimer(r, SET_PASTA);
      const brain = r.daemon.getBrain();
      if (!brain) throw new Error("expected the daemon's brain");
      // Talking over her interrupts her turn, which is no fast command: the binding stays.
      await r.client.call("chat.interrupt");
      expect(r.followUps.binding()?.label).toBe("pasta");

      brain.setDryRunMode(true);
      expect(await r.client.call("voice.clearFollowUps")).toEqual({ ok: true });
      expect(r.followUps.binding()?.label).toBe("pasta");
      brain.setDryRunMode(false);

      expect(await r.client.call("voice.clearFollowUps")).toEqual({ ok: true });
      expect(r.followUps.isLive()).toBe(false);
      const said = await r.send({ text: FIFTEEN, spoken: true });
      expect(said.reply).not.toBe(CHANGED_TO_15);
      expect(named(r, "pasta")?.durationMs).toBe(10 * MINUTE);
    },
    testLimit(30_000),
  );
});

const UNCLEAR = UNCLEAR_CORRECTION_REPLY;
const OUT_OF_RANGE = `${TIMER_RANGE_WORDS}, so I left your timers as they were.`;
const PASTA_GONE = "The pasta timer isn't running any more.";

/** A route by which his words reach the daemon's fast path; resolves with her reply. */
type Route = (r: Rig, words: string) => Promise<string>;

const ROUTES: readonly (readonly [string, Route])[] = [
  // An attached desktop's spoken turn.
  ["chat.send", async (r, words) => (await r.send({ text: words, spoken: true })).reply],
  // An attached desktop's own fast try.
  [
    "voice.fastCommand",
    async (r, words) => {
      const res = (await r.client.call("voice.fastCommand", { utterance: words })) as {
        matched: boolean;
        reply?: string;
      };
      expect(res.matched, words).toBe(true);
      return res.reply ?? "";
    },
  ],
  // The phone's push-to-talk, as Reach's `onFastVoiceCommand` asks.
  [
    "the phone",
    async (r, words) => {
      const res = await r.daemon.handleFastVoiceUtterance(words, { source: "phone" });
      if (!res.matched) throw new Error(`expected a fast command to take "${words}"`);
      return res.reply;
    },
  ],
];

/**
 * Every way a bound edit fails, said by `say`: a time she cannot place, one out of range, a
 * bound timer that is gone, and an unclear answer to her "which one?" whose pick then went.
 * Each one changes nothing, and none of it reaches her brain.
 */
async function failedBoundEdits(r: Rig, say: (words: string) => Promise<string>): Promise<void> {
  await say(SET_PASTA);
  const pasta = named(r, "pasta");
  if (!pasta) throw new Error(`expected "${SET_PASTA}" to set a timer`);
  expect(r.followUps.binding()?.timerId).toBe(pasta.id);

  expect(await say("make that 900")).toBe(UNCLEAR);
  expect(await say("make that 30 hours")).toBe(OUT_OF_RANGE);
  expect(r.followUps.binding()?.timerId).toBe(pasta.id);
  // Cancelled where no fast command saw it, so the binding still names it.
  r.timers.cancelTimersById([pasta.id]);
  expect(await say("make that 45")).toBe(PASTA_GONE);
  expect(r.followUps.isLive()).toBe(false);

  await say("set a 5 minute timer for pasta");
  await say("set a 10 minute timer for pasta");
  await say("set a 20 minute timer for tea");
  const [first] = r.timers.listActive();
  if (!first) throw new Error("expected three timers");
  expect(await say("add 5 minutes to the timer")).toMatch(/^3 timers are running: .+Which one/);
  // "Pasta" fits two of them, so she asks again among those.
  expect(await say("pasta")).toMatch(/^2 timers are running: pasta with .+ and pasta with .+\?$/);
  r.timers.cancelTimersById([first.id]);
  expect(await say("the first one")).toBe(PASTA_GONE);

  expect(r.timers.listActive().map((t) => [t.label, t.durationMs])).toEqual([
    ["pasta", 10 * MINUTE],
    ["tea", 20 * MINUTE],
  ]);
  expect(r.streamed).toEqual([]);
}

// G16 (agreed on the board): 8B-2's fast path sends self-repair nothing. A failed bound edit is
// his words not fitting, not a part of hers breaking.
describe("a failed bound edit sends her self-repair no hint", () => {
  for (const [route, via] of ROUTES) {
    it(
      `${route}: unclear, out of range, gone and an unclear "which one?" answer hint nothing`,
      async () => {
        const handed = vi.spyOn(Brain.prototype, "setRepairHints");
        const toSupervisor = vi.spyOn(RepairSupervisor.prototype, "hint");
        cleanups.push(() => {
          handed.mockRestore();
          toSupervisor.mockRestore();
        });
        const r = await startDaemon({ selfRepair: {} });
        // The sink her self-repair host handed her brain as it started.
        const sink = handed.mock.calls.map(([given]) => given).find((given) => given !== null);
        if (!sink) throw new Error("expected her self-repair host to hand her brain its sink");
        const hinted = vi.spyOn(sink, "hint");
        // Beside the host's own listener, where every voice-error and hearing-error goes.
        const { voiceAudio } = r.daemon as unknown as {
          voiceAudio: Pick<VoiceAudioController, "repair">;
        };
        const voiceRepair = vi.fn();
        cleanups.push(voiceAudio.repair.onError(voiceRepair));

        await failedBoundEdits(r, (words) => via(r, words));

        expect(voiceRepair).not.toHaveBeenCalled();
        expect(hinted).not.toHaveBeenCalled();
        // Neither listener nor sink: the host passed nothing on to its supervisor.
        expect(toSupervisor).not.toHaveBeenCalled();
      },
      testLimit(30_000),
    );
  }
});
