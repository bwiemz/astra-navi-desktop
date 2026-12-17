/**
 * Attached to her daemon over its real socket (phase 8B-1): when he talks over her, the daemon's
 * brain holds the work until his words are known, his words settle it there, and closing the
 * link that asked for the hold settles it too. The model is a fake loopback endpoint.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TurnTicket } from "../src/core/brain.ts";
import { parseFastVoiceCommand } from "../src/core/fastVoiceCommands.ts";
import { INTERRUPTION_MARK } from "../src/core/interruptionRecord.ts";
import { AttachedDaemonClient } from "../src/daemon/attachedClient.ts";
import { DaemonIpcClient, DaemonIpcServer } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { BrainEvent, HoldEnd } from "../src/shared/ipc.ts";
import { fakeHoldTimers } from "./helpers/fakeHoldTimers.ts";
import { expectNoThrownErrors, scriptedBrain } from "./helpers/scriptedBrain.ts";
import { testLimit } from "./helpers/testLimit.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
  expectNoThrownErrors();
});

const HELD: BrainEvent = { type: "hold", state: "held" };
const settled = (how: HoldEnd): BrainEvent => ({ type: "hold", state: "settled", how });
const ASKED = "USER-HOLD list my notes";
const EDIT = "no, the other folder";
const WAIT = { timeout: 20_000 } as const;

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

/**
 * A call left running while the test goes on. It is awaited later; should the test fail first,
 * closing the client rejects it, and that is not reported as a second, unhandled failure.
 */
function inFlight<T>(call: Promise<T>): Promise<T> {
  call.catch(() => undefined);
  return call;
}

/** Lets every pending microtask and the I/O already waiting run. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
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

/**
 * A daemon on its own socket whose model holds a request carrying "USER-HOLD" until it is
 * stopped or let go. An edit turn's request quotes the held request in its record, so one that
 * carries the record's mark is answered at once.
 */
async function startDaemon(): Promise<{
  daemon: AstraDaemon;
  socketPath: string;
  tokenFile: string;
  /** The last user message of every streamed model request, in order. */
  streamed: string[];
}> {
  const root = await tempDir("astra-attached-hold-");
  const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
  process.env["ASTRA_NAVI_DATA_DIR"] = join(root, "data");
  cleanups.push(() => {
    if (prevDataDir === undefined) Reflect.deleteProperty(process.env, "ASTRA_NAVI_DATA_DIR");
    else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  });
  const socketPath = join(root, "daemon.sock");
  const tokenFile = join(root, "daemon.token");
  const streamed: string[] = [];
  const daemon = new AstraDaemon({
    dataDirOverride: join(root, "data"),
    workspaceDirOverride: join(root, "workspace"),
    cacheDirOverride: join(root, "cache"),
    socketPath,
    tokenFile,
    skipBackgroundTimers: true,
    encryptionPassphrase: "attached-hold-test-passphrase",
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
      if (user.includes("USER-HOLD") && !user.includes(INTERRUPTION_MARK)) {
        await new Promise<void>((_resolve, reject) => {
          const stopped = (): void =>
            reject(new DOMException("The turn was stopped.", "AbortError"));
          if (init?.signal?.aborted) stopped();
          else init?.signal?.addEventListener("abort", stopped, { once: true });
        });
      }
      return sse("[[neutral]] Which folder do you mean, Captain?");
    },
  });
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
  return { daemon, socketPath, tokenFile, streamed };
}

/** A client on the daemon's socket, subscribed to what her brain says. */
async function attach(
  socketPath: string,
  tokenFile: string,
): Promise<{ client: DaemonIpcClient; heard: BrainEvent[] }> {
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
  return { client, heard };
}

const holds = (heard: readonly BrainEvent[]): BrainEvent[] =>
  heard.filter((event) => event.type === "hold");

/** Waits until the model has the held request, then holds the work over the socket. */
async function holdOver(
  client: DaemonIpcClient,
  streamed: readonly string[],
): Promise<{ heldAt: number }> {
  // Before her brain has started the turn, there is nothing to hold.
  await vi.waitFor(() => expect(streamed.some((user) => user.includes(ASKED))).toBe(true), WAIT);
  expect(await client.call("chat.hold")).toEqual({ result: "held" });
  return { heldAt: streamed.findIndex((user) => user.includes(ASKED)) };
}

describe("attached to her daemon, the daemon holds the work", () => {
  it(
    "barge-in, chat.hold, then chat.send with edit words while held: the edit turn runs with a record",
    async () => {
      expect(parseFastVoiceCommand(ASKED)).toBeNull();
      expect(parseFastVoiceCommand(EDIT)).toBeNull();
      const { socketPath, tokenFile, streamed } = await startDaemon();
      const { client, heard } = await attach(socketPath, tokenFile);

      const asked = inFlight(client.call("chat.send", { text: ASKED, spoken: true }));
      const { heldAt } = await holdOver(client, streamed);
      expect(await client.call("chat.send", { text: EDIT, spoken: true })).toEqual({
        ok: true,
        taskId: "default",
        reply: "",
        held: "edit",
      });

      await vi.waitFor(() => expect(streamed.length).toBeGreaterThan(heldAt + 1), WAIT);
      const edit = streamed[heldAt + 1] ?? "";
      expect(edit).toContain(INTERRUPTION_MARK);
      expect(edit).toContain(`request, as they said it: "${ASKED}"`);
      expect(edit).toContain(EDIT);
      await vi.waitFor(() => expect(holds(heard)).toHaveLength(2), WAIT);
      expect(holds(heard)).toEqual([HELD, settled("edit")]);
      await expect(asked).resolves.toMatchObject({ ok: true });
    },
    testLimit(30_000),
  );

  it(
    "closing the connection that sent chat.hold settles it link-closed",
    async () => {
      const { socketPath, tokenFile, streamed } = await startDaemon();
      const { client, heard } = await attach(socketPath, tokenFile);
      const asked = inFlight(client.call("chat.send", { text: ASKED, spoken: true }));
      await vi.waitFor(
        () => expect(streamed.some((user) => user.includes(ASKED))).toBe(true),
        WAIT,
      );

      const voice = new DaemonIpcClient({ socketPath, tokenFile });
      cleanups.push(() => voice.close());
      await voice.connect();
      expect(await voice.call("chat.hold")).toEqual({ result: "held" });
      await vi.waitFor(() => expect(holds(heard)).toEqual([HELD]), WAIT);
      await voice.close();

      await vi.waitFor(() => expect(holds(heard)).toHaveLength(2), WAIT);
      expect(holds(heard)).toEqual([HELD, settled("link-closed")]);
      await client.call("chat.interrupt");
      await expect(asked).resolves.toMatchObject({ ok: true });
    },
    testLimit(30_000),
  );

  it(
    "a timer said while held sets a real daemon timer and starts no turn",
    async () => {
      const { daemon, socketPath, tokenFile, streamed } = await startDaemon();
      const { client, heard } = await attach(socketPath, tokenFile);
      const timers = daemon.getFastVoiceTimers();
      if (!timers) throw new Error("expected the daemon's voice timers");
      expect(timers.listActive()).toEqual([]);
      const asked = inFlight(client.call("chat.send", { text: ASKED, spoken: true }));
      await holdOver(client, streamed);
      const requestsBefore = streamed.length;

      const said = (await client.call("chat.send", {
        text: "set a timer for 5 minutes",
        spoken: true,
      })) as { reply?: unknown };
      await flush();

      expect(said).toMatchObject({ ok: true, reply: "Timer set for 5 minutes." });
      expect(timers.listActive()).toHaveLength(1);
      expect(timers.listActive()[0]?.durationMs).toBe(5 * 60_000);
      expect(streamed).toHaveLength(requestsBefore);
      await vi.waitFor(() => expect(holds(heard)).toHaveLength(2), WAIT);
      expect(holds(heard)).toEqual([HELD, settled("answered-here")]);
      await client.call("chat.interrupt");
      await expect(asked).resolves.toMatchObject({ ok: true });
    },
    testLimit(30_000),
  );

  it(
    "attached keeps a queued chat.send on interrupt; embedded drops it",
    async () => {
      // Attached: the daemon's own line keeps the second message, which goes on after the stop.
      const { socketPath, tokenFile, streamed } = await startDaemon();
      const { client } = await attach(socketPath, tokenFile);
      const first = inFlight(client.call("chat.send", { text: "USER-HOLD alpha" }));
      await vi.waitFor(
        () => expect(streamed.some((user) => user.includes("USER-HOLD alpha"))).toBe(true),
        WAIT,
      );
      const second = inFlight(client.call("chat.send", { text: "beta words please" }));
      expect(await client.call("chat.interrupt")).toEqual({ ok: true });
      await vi.waitFor(
        () => expect(streamed.some((user) => user.includes("beta words please"))).toBe(true),
        WAIT,
      );
      await expect(first).resolves.toMatchObject({ ok: true });
      await expect(second).resolves.toMatchObject({ ok: true });

      // Embedded: what waits in the brain's own queue goes with the stop.
      const dir = await tempDir("astra-embedded-hold-");
      const rig = await scriptedBrain(dir, { holdTimers: fakeHoldTimers() });
      const running = deferred();
      rig.script.reply = async (prompt) => {
        running.resolve();
        await new Promise<void>((resolve) => {
          if (prompt.signal.aborted) resolve();
          else prompt.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      };
      const a = new TurnTicket();
      const b = new TurnTicket();
      rig.brain.send("alpha", { ticket: a });
      rig.brain.send("beta words please", { ticket: b });
      await running.promise;
      rig.brain.interrupt();
      expect(await b.settled).toBe("dropped");
      await rig.brain.whenIdle();
      expect(rig.prompts).toHaveLength(1);
      await rig.brain.dispose();
    },
    testLimit(30_000),
  );

  it("the desktop client's chat.send answer says how his words settled the hold", async () => {
    const answered = { ok: true, taskId: "default", reply: "", held: "edit" };
    const client = new AttachedDaemonClient({
      createClient: () => ({ call: async () => answered }) as unknown as DaemonIpcClient,
    });

    const result = await client.sendChat({ text: EDIT, spoken: true });

    const held: "released" | "edit" | undefined = result.held;
    expect(held).toBe("edit");
  });

  it(
    "frames reach the daemon in call order, even when the connection comes up while an earlier call waits for it",
    async () => {
      const root = await tempDir("astra-call-order-");
      const socketPath = join(root, "order.sock");
      const tokenFile = join(root, "order.token");
      const heard: string[] = [];
      const answer =
        (method: string) =>
        (params: Record<string, unknown>): { ok: true } => {
          heard.push(`${method} ${JSON.stringify(params)}`);
          return { ok: true };
        };
      const server = new DaemonIpcServer({
        socketPath,
        tokenFile,
        handlers: {
          "chat.send": answer("chat.send"),
          "chat.holdListener": answer("chat.holdListener"),
          "chat.releaseHold": answer("chat.releaseHold"),
        },
      });
      await server.start();
      cleanups.push(() => server.stop());
      const late = deferred();
      // Those waiting for the connection hear that it is up a moment after it is, as they do
      // after a slow check: a call made in that moment finds it up at once.
      class LateNews extends DaemonIpcClient {
        override connect(): Promise<void> {
          if (this.isConnected()) return Promise.resolve();
          return super.connect().then(() => late.promise);
        }
      }
      const client = new LateNews({ socketPath, tokenFile });
      cleanups.push(() => client.close());

      const sent = inFlight(client.call("chat.send", { text: EDIT }));
      await vi.waitFor(() => expect(client.isConnected()).toBe(true), WAIT);
      const listened = client.call("chat.holdListener", { state: "idle" });
      const released = client.call("chat.releaseHold", { how: "words" });
      late.resolve();
      await Promise.all([sent, listened, released]);

      expect(heard).toEqual([
        `chat.send ${JSON.stringify({ text: EDIT })}`,
        `chat.holdListener ${JSON.stringify({ state: "idle" })}`,
        `chat.releaseHold ${JSON.stringify({ how: "words" })}`,
      ]);
    },
    testLimit(30_000),
  );

  it(
    "what a reconnect listener sends goes ahead of the calls that waited for the new connection, which keep their order",
    async () => {
      const root = await tempDir("astra-reconnect-order-");
      const socketPath = join(root, "order.sock");
      const tokenFile = join(root, "order.token");
      const heard: string[] = [];
      const answer = (method: string) => (): { ok: true } => {
        heard.push(method);
        return { ok: true };
      };
      const handlers = {
        "chat.send": answer("chat.send"),
        "chat.holdListener": answer("chat.holdListener"),
        "screenLock.set": answer("screenLock.set"),
      };
      let server = new DaemonIpcServer({ socketPath, tokenFile, handlers });
      await server.start();
      cleanups.push(() => server.stop());
      const client = new DaemonIpcClient({ socketPath, tokenFile });
      cleanups.push(() => client.close());
      await client.call("chat.holdListener", { state: "idle" });
      client.onReconnect(() => {
        void inFlight(client.call("screenLock.set", { locked: true }));
      });

      // The daemon restarts; the next calls open a new connection and wait for it together.
      await server.stop();
      await vi.waitFor(() => expect(client.isConnected()).toBe(false), WAIT);
      server = new DaemonIpcServer({ socketPath, tokenFile, handlers });
      await server.start();
      heard.length = 0;
      const sent = client.call("chat.send", { text: EDIT });
      const listened = client.call("chat.holdListener", { state: "idle" });
      await Promise.all([sent, listened]);

      expect(heard).toEqual(["screenLock.set", "chat.send", "chat.holdListener"]);
    },
    testLimit(30_000),
  );
});
