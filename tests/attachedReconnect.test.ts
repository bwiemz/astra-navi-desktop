import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttachedDaemonClient, attachOrStartDaemon } from "../src/daemon/attachedClient.ts";
import {
  DaemonIpcClient,
  DaemonIpcServer,
  type DaemonIpcEvent,
  type DaemonRpcHandler,
} from "../src/daemon/ipcServer.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * The daemon keeps what a connection set up (its event subscription, and the capabilities its
 * `daemon.hello` named, by which permission cards and page reads find the desktop) with that
 * connection. When the link drops, the next call opens a new connection by itself, so the
 * desktop has to set both up again there, or it hears nothing from the daemon for the rest of
 * its life.
 */

const cleanups: (() => Promise<unknown> | unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const HEALTHY = {
  ok: true,
  pid: process.pid,
  startedAt: null,
  uptimeMs: 1,
  safeMode: false,
  offline: null,
  subsystems: {},
};

/**
 * A daemon's IPC server on `socketPath`, which can be restarted in place. `more` adds handlers,
 * given the server running when they are called.
 */
async function daemonAt(
  dir: string,
  more?: (server: () => DaemonIpcServer) => Record<string, DaemonRpcHandler>,
): Promise<{
  socketPath: string;
  tokenFile: string;
  server: () => DaemonIpcServer;
  restart: () => Promise<void>;
}> {
  const socketPath = join(dir, "daemon.sock");
  const tokenFile = join(dir, "daemon.token");
  const make = (): DaemonIpcServer =>
    new DaemonIpcServer({
      socketPath,
      tokenFile,
      handlers: { health: () => HEALTHY, ping: () => ({ ok: true }), ...more?.(() => current) },
    });
  let current = make();
  await current.start();
  cleanups.push(() => current.stop());
  return {
    socketPath,
    tokenFile,
    server: () => current,
    // Every connection to it drops, and what they set up goes with them.
    restart: async () => {
      await current.stop();
      current = make();
      await current.start();
    },
  };
}

/** Waits for `check` to pass, with room for a loaded CI machine (the default is 1 s). */
function settled(check: () => void): Promise<void> {
  return vi.waitFor(check, { timeout: 5_000 });
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-reconnect-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("a connection to the daemon that is opened again", () => {
  it(
    "tells its listeners when a new connection replaces a dropped one, and not on the first",
    async () => {
      const daemon = await daemonAt(await tempDir());
      const ipc = new DaemonIpcClient({
        socketPath: daemon.socketPath,
        tokenFile: daemon.tokenFile,
      });
      cleanups.push(() => ipc.close());
      let reconnects = 0;
      const stopListening = ipc.onReconnect(() => {
        reconnects += 1;
      });

      await ipc.call("ping");
      expect(reconnects).toBe(0);

      await daemon.restart();
      await settled(() => expect(ipc.isConnected()).toBe(false));
      await ipc.call("ping");
      expect(reconnects).toBe(1);

      stopListening();
      await daemon.restart();
      await settled(() => expect(ipc.isConnected()).toBe(false));
      await ipc.call("ping");
      expect(reconnects).toBe(1);
    },
    testLimit(15_000),
  );

  it(
    "tells its listeners when the daemon drops it, once it is down, and not when it is closed here",
    async () => {
      const daemon = await daemonAt(await tempDir());
      const ipc = new DaemonIpcClient({
        socketPath: daemon.socketPath,
        tokenFile: daemon.tokenFile,
      });
      cleanups.push(() => ipc.close());
      const connectedWhenTold: boolean[] = [];
      ipc.onDisconnect(() => connectedWhenTold.push(ipc.isConnected()));

      await ipc.connect();
      await ipc.close();
      await ipc.connect();
      expect(connectedWhenTold).toEqual([]);

      // Told once, of this drop alone: the connection closed above tells nobody, then or later.
      await daemon.restart();
      await settled(() => expect(connectedWhenTold).toEqual([false]));
    },
    testLimit(15_000),
  );
});

describe("an attached desktop whose link to the daemon dropped", () => {
  it(
    "still hears the daemon's broadcasts and still takes its questions once a call reconnects it",
    async () => {
      const daemon = await daemonAt(await tempDir());
      let ipc: DaemonIpcClient | undefined;
      const client = new AttachedDaemonClient({
        socketPath: daemon.socketPath,
        tokenFile: daemon.tokenFile,
        createClient: (options) => (ipc = new DaemonIpcClient(options)),
      });
      cleanups.push(() => client.detach());
      await client.connectAndVerify();
      const heard: DaemonIpcEvent[] = [];
      client.onEvent((event) => heard.push(event));
      expect(daemon.server().getBackpressureStats().activeSubscribers).toBe(1);
      expect(daemon.server().hasReverseRpcClient()).toBe(true);

      await daemon.restart();
      await settled(() => expect(ipc?.isConnected()).toBe(false));
      expect(daemon.server().getBackpressureStats().activeSubscribers).toBe(0);

      // Any call opens the new connection: the subscription and the capabilities follow it.
      await expect(client.call("ping")).resolves.toEqual({ ok: true });
      await settled(() => expect(daemon.server().getBackpressureStats().activeSubscribers).toBe(1));
      expect(daemon.server().hasReverseRpcClient()).toBe(true);

      daemon.server().broadcastEvent("mission:changed", { id: "m1" });
      await settled(() => expect(heard.map((event) => event.event)).toContain("mission:changed"));
    },
    testLimit(15_000),
  );

  it(
    "hears what the daemon announces while running the very call that reconnects it",
    async () => {
      // A call whose work the daemon announces as it runs, as a hold or a status change is: the
      // broadcast goes out before the answer. It also says whether, by then, the daemon could
      // put a question to the desktop.
      const daemon = await daemonAt(await tempDir(), (server) => ({
        announce: () => {
          server().broadcastEvent("status:changed", { by: "announce" });
          return { ok: true, desktopTakesQuestions: server().hasReverseRpcClient() };
        },
      }));
      let ipc: DaemonIpcClient | undefined;
      const client = new AttachedDaemonClient({
        socketPath: daemon.socketPath,
        tokenFile: daemon.tokenFile,
        createClient: (options) => (ipc = new DaemonIpcClient(options)),
      });
      cleanups.push(() => client.detach());
      await client.connectAndVerify();
      const heard: string[] = [];
      client.onEvent((event) => heard.push(event.event));

      await daemon.restart();
      await settled(() => expect(ipc?.isConnected()).toBe(false));

      // The call that opens the new connection is itself the one the daemon announces. The
      // subscription has to be on the new connection before the daemon runs it, or that
      // broadcast goes to nobody: the window never hears of a hold or a status change.
      await expect(client.call("announce")).resolves.toEqual({
        ok: true,
        desktopTakesQuestions: true,
      });
      // The broadcast was written before the answer, so by now it has arrived, or never will.
      expect(heard).toContain("status:changed");
    },
    testLimit(15_000),
  );

  it(
    "sets nothing up again once it has detached",
    async () => {
      const daemon = await daemonAt(await tempDir());
      let ipc: DaemonIpcClient | undefined;
      const client = new AttachedDaemonClient({
        socketPath: daemon.socketPath,
        tokenFile: daemon.tokenFile,
        createClient: (options) => (ipc = new DaemonIpcClient(options)),
      });
      await client.connectAndVerify();
      await client.detach();
      expect(daemon.server().getBackpressureStats().activeSubscribers).toBe(0);

      // Something still holding the old connection opens it again: the daemon gets no
      // subscription and no capabilities from a desktop that has let go.
      await ipc?.call("ping");
      cleanups.push(() => ipc?.close());
      // A second round trip: anything set up again would have been sent before it came back.
      await ipc?.call("ping");
      expect(daemon.server().getBackpressureStats().activeSubscribers).toBe(0);
      expect(daemon.server().hasReverseRpcClient()).toBe(false);
    },
    testLimit(15_000),
  );
});

/**
 * Held for his words (phase 8B-1), the daemon settles the hold when the link that asked for it
 * closes, and says so: but on that same link, which is gone, so the desktop never hears it. A
 * daemon that went away says nothing at all. The desktop then tells itself, so the voice side
 * and the window stop waiting for a hold that is over.
 */
describe("an attached desktop held for his words when its link drops", () => {
  const HELD = { type: "hold", state: "held" };
  const settledBy = (how: string): Record<string, unknown> => ({
    type: "hold",
    state: "settled",
    how,
  });

  /**
   * An attached desktop, the brain events its listeners were given, in order, and how many times
   * its link dropped. A drop is counted after the desktop itself heard of it.
   */
  async function heldDesktop(
    more?: (server: () => DaemonIpcServer) => Record<string, DaemonRpcHandler>,
  ): Promise<{
    daemon: Awaited<ReturnType<typeof daemonAt>>;
    client: AttachedDaemonClient;
    ipc: DaemonIpcClient;
    brainEvents: unknown[];
    drops: () => number;
  }> {
    const daemon = await daemonAt(await tempDir(), more);
    let made: DaemonIpcClient | undefined;
    const client = new AttachedDaemonClient({
      socketPath: daemon.socketPath,
      tokenFile: daemon.tokenFile,
      createClient: (options) => (made = new DaemonIpcClient(options)),
    });
    cleanups.push(() => client.detach());
    await client.connectAndVerify();
    if (!made) throw new Error("the desktop made no connection");
    const ipc = made;
    const brainEvents: unknown[] = [];
    client.onEvent((event) => {
      if (event.event === "brain:event") brainEvents.push(event.params);
    });
    let drops = 0;
    // Listeners are told in the order they were added: the desktop's own came first.
    ipc.onDisconnect(() => (drops += 1));
    return { daemon, client, ipc, brainEvents, drops: () => drops };
  }

  it(
    "ends the hold here when the daemon drops the link while she is held",
    async () => {
      const { daemon, client, brainEvents, drops } = await heldDesktop();
      daemon.server().broadcastEvent("brain:event", HELD);
      await settled(() => expect(brainEvents).toEqual([HELD]));

      // A frame past the daemon's 1 MiB limit: it closes this link and goes on running.
      const dropped = client.call("ping", { pad: "x".repeat(1_200_000) });
      await expect(dropped).rejects.toThrow();
      await settled(() => expect(drops()).toBe(1));

      expect(brainEvents).toEqual([HELD, settledBy("link-closed")]);
    },
    testLimit(15_000),
  );

  it(
    "ends the hold here when the daemon goes away while she is held, saying nothing",
    async () => {
      const { daemon, brainEvents, drops } = await heldDesktop();
      daemon.server().broadcastEvent("brain:event", HELD);
      await settled(() => expect(brainEvents).toEqual([HELD]));

      await daemon.restart();
      await settled(() => expect(drops()).toBe(1));

      expect(brainEvents).toEqual([HELD, settledBy("link-closed")]);
    },
    testLimit(15_000),
  );

  it(
    "adds nothing when the daemon's own word that the hold ended came first",
    async () => {
      const { daemon, brainEvents, drops } = await heldDesktop();
      daemon.server().broadcastEvent("brain:event", HELD);
      daemon.server().broadcastEvent("brain:event", settledBy("answered-here"));
      await settled(() => expect(brainEvents).toHaveLength(2));

      await daemon.restart();
      await settled(() => expect(drops()).toBe(1));

      expect(brainEvents).toEqual([HELD, settledBy("answered-here")]);
    },
    testLimit(15_000),
  );

  it(
    "adds nothing when the link drops while the desktop is letting go of the daemon",
    async () => {
      const { daemon, client, ipc, brainEvents, drops } = await heldDesktop();
      daemon.server().broadcastEvent("brain:event", HELD);
      await settled(() => expect(brainEvents).toEqual([HELD]));

      // The daemon goes away while the desktop tells it that it is leaving: the desktop still
      // has its listeners then, and the link it is letting go of is still its live one.
      const call = ipc.call.bind(ipc);
      vi.spyOn(ipc, "call").mockImplementation(async (method, params, onEvent) => {
        if (method !== "events.unsubscribe") return call(method, params, onEvent);
        await daemon.restart();
        await settled(() => expect(drops()).toBe(1));
        throw new Error("Daemon IPC connection closed.");
      });
      await client.detach();

      expect(drops()).toBe(1);
      expect(brainEvents).toEqual([HELD]);
    },
    testLimit(15_000),
  );

  it(
    "adds nothing when the desktop quits while she is held",
    async () => {
      const daemon = await daemonAt(await tempDir());
      let ipc: DaemonIpcClient | undefined;
      const handle = await attachOrStartDaemon({
        socketPath: daemon.socketPath,
        tokenFile: daemon.tokenFile,
        createClient: (options) => (ipc = new DaemonIpcClient(options)),
        createEmbeddedDaemon: () => {
          throw new Error("a daemon is running, so none is started here");
        },
      });
      cleanups.push(() => handle.dispose());
      expect(handle.mode).toBe("attached");
      const brainEvents: unknown[] = [];
      handle.client?.onEvent((event) => {
        if (event.event === "brain:event") brainEvents.push(event.params);
      });
      daemon.server().broadcastEvent("brain:event", HELD);
      await settled(() => expect(brainEvents).toEqual([HELD]));

      // What quitting the app runs once she is attached: it lets go of the daemon, which goes on.
      await handle.dispose();
      // Stopping the daemon now reaches no connection of the desktop's.
      await daemon.restart();

      expect(ipc?.isConnected()).toBe(false);
      expect(brainEvents).toEqual([HELD]);
    },
    testLimit(15_000),
  );

  it(
    "ends the hold here when the call that opened the link again was the one that asked for it",
    async () => {
      const { daemon, client, brainEvents, drops } = await heldDesktop((server) => ({
        "chat.hold": () => {
          server().broadcastEvent("brain:event", HELD);
          return { result: "held" };
        },
      }));
      await daemon.restart();
      await settled(() => expect(drops()).toBe(1));

      // His talking over her is the call that opens the link again. The desktop subscribes
      // again ahead of it, so it hears the daemon hold her, as well as the answer.
      await expect(client.holdChat()).resolves.toBe("held");
      await settled(() => expect(daemon.server().getBackpressureStats().activeSubscribers).toBe(1));
      expect(brainEvents).toEqual([HELD]);

      await daemon.restart();
      await settled(() => expect(drops()).toBe(2));

      expect(brainEvents).toEqual([HELD, settledBy("link-closed")]);
    },
    testLimit(15_000),
  );

  it(
    "ends the hold here when only the answer said she was held",
    async () => {
      // A hold the daemon did not announce (or whose broadcast was dropped): the answer alone
      // tells the desktop she is held.
      const { daemon, client, brainEvents, drops } = await heldDesktop(() => ({
        "chat.hold": () => ({ result: "held" }),
      }));
      await expect(client.holdChat()).resolves.toBe("held");
      expect(brainEvents).toEqual([]);

      await daemon.restart();
      await settled(() => expect(drops()).toBe(1));

      expect(brainEvents).toEqual([settledBy("link-closed")]);
    },
    testLimit(15_000),
  );

  it(
    "adds nothing when the hold it asked for had ended before the answer came",
    async () => {
      const { daemon, client, brainEvents, drops } = await heldDesktop((server) => ({
        "chat.hold": () => {
          server().broadcastEvent("brain:event", HELD);
          server().broadcastEvent("brain:event", settledBy("limit"));
          return { result: "held" };
        },
      }));
      await expect(client.holdChat()).resolves.toBe("held");
      expect(brainEvents).toEqual([HELD, settledBy("limit")]);

      await daemon.restart();
      await settled(() => expect(drops()).toBe(1));

      expect(brainEvents).toEqual([HELD, settledBy("limit")]);
    },
    testLimit(15_000),
  );
});
