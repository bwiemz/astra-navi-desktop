import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttachedDaemonClient } from "../src/daemon/attachedClient.ts";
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
