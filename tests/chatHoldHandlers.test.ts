/**
 * Attached to her daemon (phase 8B-1): the daemon's brain owns the hold. The `chat.*` handlers
 * on a real brain, with fake deps: what `chat.send` does with his words while her work is held,
 * and what the hold's own calls refuse.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  parseFastVoiceCommand,
  tryHandleFastVoiceCommand,
  type FastVoiceCommandResult,
} from "../src/core/fastVoiceCommands.ts";
import { HOLD_CAP_MS, HOLD_IDLE_LIMIT_MS } from "../src/core/talkOverHold.ts";
import { INTERRUPTION_MARK } from "../src/core/interruptionRecord.ts";
import {
  SpatialContextBinder,
  type SpatialContext,
  type SpatialElementInfo,
  type SpatialWindowInfo,
} from "../src/core/spatialBinding.ts";
import {
  createChatHoldHandlers,
  parseChatSendParams,
  type ChatHoldHandlerDeps,
  type ChatSendInput,
  type ChatSendResult,
} from "../src/daemon/handlers/chatHoldHandlers.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import type { BrainEvent, HoldEnd } from "../src/shared/ipc.ts";
import { fakeHoldTimers } from "./helpers/fakeHoldTimers.ts";
import {
  expectNoThrownErrors,
  scriptedBrain,
  type ScriptedBrain,
} from "./helpers/scriptedBrain.ts";

afterEach(() => expectNoThrownErrors());

const HELD: BrainEvent = { type: "hold", state: "held" };
const settled = (how: HoldEnd): BrainEvent => ({ type: "hold", state: "settled", how });
const ASKED = "Tidy my downloads folder.";
const EDIT = "no, the other folder";
/** What the daemon's fast path answers "where were we" with when no task is kept. */
const NOTHING_ACTIVE = "Nothing is currently active in the Mission Inbox.";
/** A reply that claims nothing, so no follow-through check sends her back. */
const NEUTRAL_REPLY = "[[neutral]] Which folder do you mean, Captain?";

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function whenAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** Lets every pending microtask run: a turn that was going to start has started by then. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

type FastHandler = ChatHoldHandlerDeps["handleFastVoiceUtterance"];

interface Rig extends ScriptedBrain {
  timers: ReturnType<typeof fakeHoldTimers>;
  /** What `deps.sendChat` (the queued path) was given, in order. */
  queued: ChatSendInput[];
  sendChat: Mock<ChatHoldHandlerDeps["sendChat"]>;
  /** What `chat.send` streamed back to its caller. */
  emitted: { event: string; params: unknown }[];
  /** The daemon's fast path; the real one by default. */
  fast: FastHandler;
  /** Turn `n` (1-based): it starts, then runs until stopped or finished. */
  turn(n: number): { started: Promise<void>; finish(): void };
  call(method: string, params?: Record<string, unknown>, ctx?: DaemonRpcContext): Promise<unknown>;
  send(params: Record<string, unknown>): Promise<ChatSendResult>;
  holdEvents(): BrainEvent[];
  /** Ends every turn still running and waits for her to go idle. */
  finish(): Promise<void>;
}

async function rig(
  dir: string,
  options: { spatialBinder?: SpatialContextBinder } = {},
): Promise<Rig> {
  const timers = fakeHoldTimers();
  const scripted = await scriptedBrain(dir, { holdTimers: timers });
  const turns = new Map<number, { started: Deferred; finished: Deferred }>();
  const turnAt = (n: number): { started: Deferred; finished: Deferred } => {
    let found = turns.get(n);
    if (!found) {
      found = { started: deferred(), finished: deferred() };
      turns.set(n, found);
    }
    return found;
  };
  scripted.script.reply = async (prompt, n) => {
    const { started, finished } = turnAt(n);
    started.resolve();
    await Promise.race([whenAborted(prompt.signal), finished.promise]);
    if (!prompt.signal.aborted) prompt.say(NEUTRAL_REPLY);
  };
  const queued: ChatSendInput[] = [];
  const sendChat = vi.fn<ChatHoldHandlerDeps["sendChat"]>(async (input) => {
    queued.push(input);
    return { ok: true, taskId: input.taskId ?? "default", reply: "queued" };
  });
  const emitted: { event: string; params: unknown }[] = [];
  const ctx: DaemonRpcContext = { emitEvent: (event, params) => emitted.push({ event, params }) };
  const self: Rig = {
    ...scripted,
    timers,
    queued,
    sendChat,
    emitted,
    // As the daemon's own fast path: its stop interrupts her brain, and nothing else is kept.
    fast: (text, opts): Promise<FastVoiceCommandResult> =>
      tryHandleFastVoiceCommand(text, {
        source: opts.source,
        dryRun: opts.dryRun,
        ...(opts.onAudioFrame ? { onAudioFrame: opts.onAudioFrame } : {}),
        interruptTurn: () => scripted.brain.interrupt(),
      }),
    turn: (n) => {
      const { started, finished } = turnAt(n);
      return { started: started.promise, finish: finished.resolve };
    },
    call: async (method, params = {}, callCtx = ctx) => {
      const handler = handlers[method];
      if (!handler) throw new Error(`no ${method} handler`);
      return handler(params, callCtx);
    },
    send: async (params) => (await self.call("chat.send", params)) as ChatSendResult,
    holdEvents: () => scripted.events.filter((event) => event.type === "hold"),
    finish: async () => {
      for (const { finished } of turns.values()) finished.resolve();
      await scripted.brain.whenIdle();
    },
  };
  const handlers = createChatHoldHandlers({
    getBrain: () => scripted.brain,
    getSpatialBinder: () => options.spatialBinder ?? null,
    sendChat,
    handleFastVoiceUtterance: (text, opts) => self.fast(text, opts),
  }).buildRpcHandlers();
  return self;
}

/** Her answer to his words is running, and held: he has started talking over her. */
async function heldAnswer(r: Rig, options: { taskId?: string } = {}): Promise<void> {
  r.brain.send(ASKED, { spoken: true, ...options });
  await r.turn(1).started;
  expect(await r.call("chat.hold")).toEqual({ result: "held" });
}

/** What the pointer rested on, as the desktop sends it. */
function pointedAt(window: SpatialWindowInfo, element: SpatialElementInfo): SpatialContext {
  return {
    coordinates: { x: 40, y: 60 },
    x: 40,
    y: 60,
    window,
    element,
    platform: "linux",
    capturedAtMs: 1_000,
    stale: false,
    degraded: false,
    promptContext: "",
    summary: "",
  };
}

describe("chat.send while the daemon holds her work", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-chat-hold-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  it("a daemon-owned fast command sent while held is answered by the daemon's fast path and releases with answered-here", async () => {
    expect(parseFastVoiceCommand("where were we")?.kind).toBe("task_status");
    const r = await rig(dir);
    await heldAnswer(r);

    const result = await r.send({ text: "where were we", spoken: true });
    await flush();

    expect(result).toEqual({ ok: true, taskId: "default", reply: NOTHING_ACTIVE });
    expect(r.emitted).toContainEqual({ event: "text", params: { delta: NOTHING_ACTIVE } });
    expect(r.holdEvents()).toEqual([HELD, settled("answered-here")]);
    expect(r.prompts).toHaveLength(1);
    expect(r.sendChat).not.toHaveBeenCalled();
    await r.finish();
    await r.brain.dispose();
  });

  it("a stop word answered by the daemon's fast path while held never releases", async () => {
    const r = await rig(dir);
    await heldAnswer(r);
    const release = vi.spyOn(r.brain, "releaseHold");

    const result = await r.send({ text: "stop", spoken: true });

    expect(result).toEqual({ ok: true, taskId: "default", reply: "Stopped." });
    expect(r.holdEvents()).toEqual([HELD, settled("aborted")]);
    expect(release).not.toHaveBeenCalled();
    expect(r.sendChat).not.toHaveBeenCalled();
    await r.finish();
    expect(r.prompts).toHaveLength(1);
    await r.brain.dispose();
  });

  it("a held stop in dry-run over chat.send aborts and does not reply with the preview text", async () => {
    const r = await rig(dir);
    await heldAnswer(r);
    const release = vi.spyOn(r.brain, "releaseHold");

    const result = await r.send({ text: "stop", spoken: true, dryRun: true });

    // Not marked as a preview: the stop really happened.
    expect(result).toEqual({ ok: true, taskId: "default", reply: "Stopped." });
    expect(r.holdEvents()).toEqual([HELD, settled("aborted")]);
    expect(release).not.toHaveBeenCalled();
    expect(r.emitted).toContainEqual({ event: "text", params: { delta: "Stopped." } });
    expect(JSON.stringify(r.emitted)).not.toContain("Dry-run preview");
    await r.finish();
    expect(r.prompts).toHaveLength(1);
    await r.brain.dispose();
  });

  it("chat.send cannot set interruption or the other brain-only fields", async () => {
    const smuggled = {
      interruption: true,
      ownerWords: "drop everything",
      continuation: true,
      event: true,
      taskId: "queue:9",
    };
    const r = await rig(dir);

    // Not held: the queued path is given none of them.
    await r.send({ text: "hello there", ...smuggled });
    expect(r.queued).toHaveLength(1);
    const [plain] = r.queued;
    for (const field of ["interruption", "ownerWords", "continuation", "event"]) {
      expect(plain).not.toHaveProperty(field);
    }
    expect(plain?.taskId).toBeUndefined();
    // A bare "queue" is a background job's id too (one queued with no id of its own).
    await r.send({ text: "hello again", ...smuggled, taskId: "queue" });
    expect(r.queued).toHaveLength(2);
    expect(r.queued[1]?.taskId).toBeUndefined();

    // Held: the edit turn's record and its mark come from the brain alone.
    await heldAnswer(r, { taskId: "task-a" });
    expect(await r.send({ text: EDIT, ...smuggled })).toEqual({
      ok: true,
      taskId: "default",
      reply: "",
      held: "edit",
    });
    await r.turn(2).started;
    const edit = r.prompts[1]?.text ?? "";
    expect(edit).toContain(EDIT);
    expect(edit.split(INTERRUPTION_MARK)).toHaveLength(2);
    await r.finish();
    expect(r.traces.find((trace) => trace.said.includes(EDIT))?.afterInterruption).toBe(true);
    expect(r.activeTasks).not.toContain("queue:9");
    expect(r.queued).toHaveLength(2);
    await r.brain.dispose();
  });

  it("the held path runs no engine.setActiveTask", async () => {
    const r = await rig(dir);
    await heldAnswer(r, { taskId: "task-a" });

    expect(await r.send({ text: EDIT, taskId: "task-b" })).toMatchObject({ held: "edit" });
    await r.turn(2).started;
    await r.finish();

    expect(r.sendChat).not.toHaveBeenCalled();
    expect(r.activeTasks.length).toBeGreaterThan(0);
    expect(new Set(r.activeTasks)).toEqual(new Set(["task-a"]));
    await r.brain.dispose();
  });

  it("chat.send arriving after the hold settled queues as today", async () => {
    const r = await rig(dir);
    await heldAnswer(r);
    expect(await r.call("chat.releaseHold", { how: "no-words" })).toEqual({
      ok: true,
      released: true,
    });

    const result = await r.send({ text: EDIT, spoken: true, taskId: "task-b" });
    await flush();

    expect(result).toEqual({ ok: true, taskId: "task-b", reply: "queued" });
    expect(r.queued).toHaveLength(1);
    expect(r.queued[0]).toMatchObject({ text: EDIT, spoken: true, taskId: "task-b" });
    expect(r.holdEvents()).toEqual([HELD, settled("no-words")]);
    expect(r.prompts).toHaveLength(1);
    await r.finish();
    await r.brain.dispose();
  });

  it("a hold that settles while the fast path runs falls back to the queued path", async () => {
    const r = await rig(dir);
    await heldAnswer(r);
    expect(await r.call("chat.holdListener", { state: "idle" })).toEqual({ ok: true });
    // The idle limit runs out while the fast path is still deciding.
    r.fast = async () => {
      r.timers.advance(HOLD_IDLE_LIMIT_MS);
      return { matched: false };
    };

    const result = await r.send({ text: EDIT, spoken: true });
    await flush();

    expect(result).toEqual({ ok: true, taskId: "default", reply: "queued" });
    expect(r.queued).toEqual([expect.objectContaining({ text: EDIT, spoken: true })]);
    expect(r.holdEvents()).toEqual([HELD, settled("limit")]);
    expect(r.prompts).toHaveLength(1);
    await r.finish();
    await r.brain.dispose();
  });

  it("a typed chat.send while held settles the hold in the daemon", async () => {
    const r = await rig(dir);
    await heldAnswer(r);

    expect(await r.send({ text: EDIT, spoken: false })).toEqual({
      ok: true,
      taskId: "default",
      reply: "",
      held: "edit",
    });
    await r.turn(2).started;
    // He talks over the edit's answer too, and only says to carry on.
    expect(await r.call("chat.hold")).toEqual({ result: "held" });
    expect(await r.send({ text: "keep going", spoken: false })).toEqual({
      ok: true,
      taskId: "default",
      reply: "",
      held: "released",
    });
    await flush();

    expect(r.holdEvents()).toEqual([HELD, settled("edit"), HELD, settled("words")]);
    expect(r.prompts).toHaveLength(2);
    expect(r.sendChat).not.toHaveBeenCalled();
    await r.finish();
    await r.brain.dispose();
  });

  it("negated-cancel chat.send while held releases the hold in the daemon without aborting", async () => {
    for (const phrase of [
      "don't stop everything",
      "do not stop everything",
      "don't cancel",
      "wait, don't abort",
      "never mind, don't stop everything",
    ]) {
      const r = await rig(dir);
      await heldAnswer(r);

      expect(await r.send({ text: phrase, spoken: true }), phrase).toEqual({
        ok: true,
        taskId: "default",
        reply: "",
        held: "released",
      });
      await flush();

      expect(r.prompts[0]?.signal.aborted, phrase).toBe(false);
      expect(r.holdEvents(), phrase).toEqual([HELD, settled("words")]);
      expect(r.prompts, phrase).toHaveLength(1);
      expect(r.sendChat, phrase).not.toHaveBeenCalled();
      await r.finish();
      await r.brain.dispose();
    }
  });

  it("a held chat.send from a desktop that draws cards gives the brain showsCards", async () => {
    const r = await rig(dir);
    await heldAnswer(r);
    const send = vi.spyOn(r.brain, "send");

    expect(await r.send({ text: EDIT, spoken: false, showsCards: true })).toMatchObject({
      held: "edit",
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[1]).toMatchObject({ showsCards: true });
    await r.turn(2).started;
    await r.finish();
    await r.brain.dispose();
  });

  it("a spoken edit, then the listener's idle in the same tick, settles as an edit and never by the limit", async () => {
    const r = await rig(dir);
    await heldAnswer(r);

    // As the desktop writes them on its one link: his words, then the listener going idle. The
    // idle reaches the hold while the words are still with the fast path, and starts its limit.
    const sent = r.send({ text: EDIT, spoken: true });
    const idle = r.call("chat.holdListener", { state: "idle" });
    // Still held, with the idle limit running beside the cap.
    expect(r.brain.isHeldForWords()).toBe(true);
    expect(r.timers.active()).toBe(2);

    expect(await sent).toEqual({ ok: true, taskId: "default", reply: "", held: "edit" });
    expect(await idle).toEqual({ ok: true });
    // The edit took the limit with it.
    expect(r.timers.active()).toBe(0);
    r.timers.advance(HOLD_IDLE_LIMIT_MS + 1);
    await r.turn(2).started;
    expect(r.holdEvents()).toEqual([HELD, settled("edit")]);
    expect(r.prompts[1]?.text).toContain(EDIT);
    expect(r.sendChat).not.toHaveBeenCalled();
    await r.finish();
    await r.brain.dispose();
  });

  it("a held chat.send with pointerContext keeps the pointed element in the edit turn", async () => {
    const pointer = pointedAt(
      { id: "w1", app: "Files", title: "Projects" },
      { role: "list item", name: "Invoices" },
    );
    const r = await rig(dir, { spatialBinder: new SpatialContextBinder() });
    await heldAnswer(r);

    expect(await r.send({ text: "no, that folder", pointerContext: pointer })).toMatchObject({
      held: "edit",
    });
    await r.turn(2).started;

    const edit = r.prompts[1]?.text ?? "";
    expect(edit).toContain("no, that folder");
    expect(edit).toContain('<pointed_element untrusted="true"');
    expect(edit).toContain('name="Invoices"');
    await r.finish();
    await r.brain.dispose();
  });

  it("an excluded window gives no pointer text on the held path", async () => {
    const pointer = pointedAt(
      { id: "w2", app: "Northwind", title: "Accounts" },
      { role: "text", name: "Recovery words" },
    );
    // A binder made here would show it: only the daemon's own knows the window is kept out.
    expect(new SpatialContextBinder().formatForPrompt(pointer)).toContain("Northwind");
    const r = await rig(dir, {
      spatialBinder: new SpatialContextBinder({ excludedApps: ["northwind"] }),
    });
    await heldAnswer(r);

    expect(await r.send({ text: "no, read that one", pointerContext: pointer })).toMatchObject({
      held: "edit",
    });
    await r.turn(2).started;

    const edit = r.prompts[1]?.text ?? "";
    expect(edit).toContain("no, read that one");
    expect(edit).not.toContain("<pointed_element");
    expect(edit).not.toContain("Northwind");
    expect(edit).not.toContain("Recovery words");
    await r.finish();
    await r.brain.dispose();
  });
});

describe("the hold's own calls", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-chat-hold-calls-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  it("a dropped link the handler cannot see is settled by the daemon's own limit", async () => {
    const r = await rig(dir);
    r.brain.send(ASKED, { spoken: true });
    await r.turn(1).started;
    // An in-process call: no connection signal to close.
    expect(await r.call("chat.hold", {}, { emitEvent: () => undefined })).toEqual({
      result: "held",
    });

    r.timers.advance(HOLD_CAP_MS - 1);
    expect(r.brain.isHeldForWords()).toBe(true);
    r.timers.advance(1);

    expect(r.holdEvents()).toEqual([HELD, settled("cap")]);
    await r.finish();
    await r.brain.dispose();
  });

  it("chat.holdListener and chat.releaseHold refuse values outside their lists", async () => {
    const r = await rig(dir);
    await heldAnswer(r);
    const listen = vi.spyOn(r.brain, "holdListenerState");
    const release = vi.spyOn(r.brain, "releaseHold");

    for (const state of ["listening", "", 3, null, undefined]) {
      await expect(r.call("chat.holdListener", { state })).rejects.toThrow(/chat\.holdListener/);
    }
    // `link-closed` is the daemon's own, from the connection: never taken from the wire.
    for (const how of ["link-closed", "limit", "cap", "aborted", "edit", "", 1, undefined]) {
      await expect(r.call("chat.releaseHold", { how })).rejects.toThrow(/chat\.releaseHold/);
    }
    expect(listen).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(r.brain.isHeldForWords()).toBe(true);

    expect(await r.call("chat.holdListener", { state: "idle" })).toEqual({ ok: true });
    expect(listen).toHaveBeenCalledWith("idle");
    expect(await r.call("chat.releaseHold", { how: "not-for-her" })).toEqual({
      ok: true,
      released: true,
    });
    expect(await r.call("chat.releaseHold", { how: "words" })).toEqual({
      ok: true,
      released: false,
    });
    expect(r.holdEvents()).toEqual([HELD, settled("not-for-her")]);
    await r.finish();
    await r.brain.dispose();
  });
});

describe("overReadOut", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-chat-hold-echo-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  /** The rig's fast path, as the daemon wires it: the flag and the hands switch both reach it. */
  function withHandsSwitch(r: Rig): Mock<(enabled: boolean) => void> {
    const setHandsOff = vi.fn<(enabled: boolean) => void>();
    r.fast = (text, opts): Promise<FastVoiceCommandResult> =>
      tryHandleFastVoiceCommand(text, {
        source: opts.source,
        dryRun: opts.dryRun,
        ...(opts.overReadOut === true ? { overReadOut: true } : {}),
        setHandsOff,
        interruptTurn: () => r.brain.interrupt(),
      });
    return setHandsOff;
  }

  it("is read only as the boolean true", () => {
    expect(parseChatSendParams({ text: "x", overReadOut: true })).toMatchObject({
      overReadOut: true,
    });
    for (const value of ["true", 1, null, false, undefined]) {
      expect(parseChatSendParams({ text: "x", overReadOut: value })).not.toHaveProperty(
        "overReadOut",
      );
    }
    expect(parseChatSendParams({ text: "x" })).not.toHaveProperty("overReadOut");
  });

  it("a flagged 'resume hands' while held does not switch hands on, and the brain gets the flag", async () => {
    const r = await rig(dir);
    const setHandsOff = withHandsSwitch(r);
    await heldAnswer(r);
    const send = vi.spyOn(r.brain, "send");

    await r.send({ text: "resume hands", spoken: true, overReadOut: true });

    // The send is the proof the utterance was handled: only now can "never called" mean anything.
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[1]).toMatchObject({ overReadOut: true });
    expect(setHandsOff).not.toHaveBeenCalled();
    await r.turn(2).started;
    r.turn(2).finish();
    await r.finish();
    await r.brain.dispose();
  });

  it("the same words unflagged while held do switch hands on", async () => {
    const r = await rig(dir);
    const setHandsOff = withHandsSwitch(r);
    await heldAnswer(r);
    const send = vi.spyOn(r.brain, "send");

    await r.send({ text: "resume hands", spoken: true });

    expect(setHandsOff).toHaveBeenCalledWith(false);
    expect(send).not.toHaveBeenCalled();
    await r.finish();
    await r.brain.dispose();
  });

  it("a flagged 'stop' while held still interrupts her", async () => {
    const r = await rig(dir);
    withHandsSwitch(r);
    await heldAnswer(r);

    const result = await r.send({ text: "stop", spoken: true, overReadOut: true });

    expect(result).toEqual({ ok: true, taskId: "default", reply: "Stopped." });
    expect(r.holdEvents()).toEqual([HELD, settled("aborted")]);
    await r.finish();
    await r.brain.dispose();
  });

  it("a flagged send while held reaches the brain with the flag and leaves the follow-up memory alone", async () => {
    const r = await rig(dir);
    const clear = vi.fn();
    const handlers = createChatHoldHandlers({
      getBrain: () => r.brain,
      getSpatialBinder: () => null,
      sendChat: r.sendChat,
      handleFastVoiceUtterance: (text, opts) => r.fast(text, opts),
      clearFastFollowUps: clear,
    }).buildRpcHandlers();
    const call = async (params: Record<string, unknown>): Promise<unknown> =>
      handlers["chat.send"]?.(params, { emitEvent: () => undefined });
    await heldAnswer(r);
    const send = vi.spyOn(r.brain, "send");

    await call({ text: EDIT, spoken: true, overReadOut: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[1]).toMatchObject({ overReadOut: true });
    expect(clear).not.toHaveBeenCalled();
    await r.turn(2).started;
    r.turn(2).finish();
    await r.finish();
    await r.brain.dispose();
  });
});

describe("heardRaw: his words as they read without the words he taught", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-chat-hold-raw-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  it("is carried as text, left out when absent, and refused when it is anything else", () => {
    expect(parseChatSendParams({ text: "x", heardRaw: "y" })).toMatchObject({ heardRaw: "y" });
    expect(parseChatSendParams({ text: "x" })).not.toHaveProperty("heardRaw");
    for (const value of [1, null, {}, ["y"], true]) {
      expect(() => parseChatSendParams({ text: "x", heardRaw: value })).toThrow(
        "chat.send heardRaw must be text.",
      );
    }
    const long = "y".repeat(50_000);
    expect(parseChatSendParams({ text: "x", heardRaw: long })).toMatchObject({ heardRaw: long });
  });

  it("is carried to the queued path when nothing is held", async () => {
    const r = await rig(dir);
    await r.send({ text: "open on NSL", spoken: true, heardRaw: "open on en es el" });
    expect(r.queued[0]).toMatchObject({ text: "open on NSL", heardRaw: "open on en es el" });
    await r.finish();
    await r.brain.dispose();
  });

  it("a non-text heardRaw refuses the call", async () => {
    const r = await rig(dir);
    await expect(r.send({ text: "x", spoken: true, heardRaw: 5 })).rejects.toThrow(
      "chat.send heardRaw must be text.",
    );
    await r.finish();
    await r.brain.dispose();
  });

  it("while held, the brain gets it, and 'keep going' from 'keep goin' is an edit", async () => {
    const r = await rig(dir);
    await heldAnswer(r);
    const send = vi.spyOn(r.brain, "send");

    const result = await r.send({ text: "keep going", spoken: true, heardRaw: "keep goin" });

    expect(result).toMatchObject({ held: "edit" });
    expect(send.mock.calls[0]?.[1]).toMatchObject({ heardRaw: "keep goin" });
    expect(r.holdEvents()).toEqual([HELD, settled("edit")]);
    await r.turn(2).started;
    await r.finish();
    await r.brain.dispose();
  });

  it("control: the same words with no heardRaw release the hold", async () => {
    const r = await rig(dir);
    await heldAnswer(r);
    const send = vi.spyOn(r.brain, "send");

    const result = await r.send({ text: "keep going", spoken: true });

    expect(result).toMatchObject({ held: "released" });
    expect(send.mock.calls[0]?.[1]).not.toHaveProperty("heardRaw");
    await r.finish();
    await r.brain.dispose();
  });

  it("while held, 'stop' taught from 'stoop' is not the stop command", async () => {
    const r = await rig(dir);
    await heldAnswer(r);
    const send = vi.spyOn(r.brain, "send");

    const result = await r.send({ text: "stop", spoken: true, heardRaw: "stoop" });

    expect(result).toMatchObject({ held: "edit" });
    expect(result.reply).toBe("");
    expect(send).toHaveBeenCalledTimes(1);
    expect(r.holdEvents()).toEqual([HELD, settled("edit")]);
    await r.turn(2).started;
    await r.finish();
    await r.brain.dispose();
  });

  it("while held, a fast command taught from other words is not run", async () => {
    const r = await rig(dir);
    await heldAnswer(r);
    const send = vi.spyOn(r.brain, "send");

    const result = await r.send({ text: "where were we", spoken: true, heardRaw: "wear were we" });

    expect(result.reply).not.toBe(NOTHING_ACTIVE);
    expect(send).toHaveBeenCalledTimes(1);
    expect(r.holdEvents()).toEqual([HELD, settled("edit")]);
    await r.turn(2).started;
    await r.finish();
    await r.brain.dispose();
  });

  it("while held, the pointer text goes on heardRaw as it goes on the words", async () => {
    const pointer = pointedAt(
      { id: "w1", app: "Files", title: "Projects" },
      { role: "list item", name: "Invoices" },
    );
    const r = await rig(dir, { spatialBinder: new SpatialContextBinder() });
    await heldAnswer(r);
    const send = vi.spyOn(r.brain, "send");

    await r.send({ text: "no, that NSL", heardRaw: "no, that en es el", pointerContext: pointer });

    const sentText = send.mock.calls[0]?.[0] ?? "";
    const appended = sentText.slice("no, that NSL".length);
    expect(appended).toContain('name="Invoices"');
    expect(send.mock.calls[0]?.[1]?.heardRaw).toBe(`no, that en es el${appended}`);
    await r.turn(2).started;
    expect(r.prompts[1]?.text).not.toContain("en es el");
    await r.finish();
    await r.brain.dispose();
  });
});
