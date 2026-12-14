import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttachedDaemonClient } from "../src/daemon/attachedClient.ts";
import { DaemonIpcClient, DaemonIpcServer } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * The daemon refuses the PC's commands that the lock screen does not allow only while it knows
 * the PC is locked, and the desktop tells it only when the lock changes. A daemon that restarted
 * starts out unlocked, and a set sent while the link was down never arrived, so the desktop's
 * client keeps the state and keeps the daemon told.
 */

const cleanups: (() => Promise<unknown> | unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-screenlock-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Waits for `check` to pass, with room for a loaded CI machine (the default is 1 s). */
function settled(check: () => void): Promise<void> {
  return vi.waitFor(check, { timeout: 5_000 });
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const HEALTHY = {
  ok: true,
  pid: process.pid,
  startedAt: null,
  uptimeMs: 1,
  safeMode: false,
  offline: null,
  subsystems: {},
};

/** Retries far enough off that only a new connection can re-send the state. */
const NO_RETRY_SOON = { firstMs: 60_000, maxMs: 60_000 };
const QUICK_RETRY = { firstMs: 20, maxMs: 100 };

/**
 * A daemon's IPC server that keeps a lock state the way the daemon does: one value, unlocked
 * when it starts. `probe` answers with the state it held when the call arrived.
 */
async function lockKeepingDaemon(dir: string): Promise<{
  socketPath: string;
  tokenFile: string;
  /** Every `screenLock.set` the running server took, in order. */
  sets: () => boolean[];
  stop: () => Promise<void>;
  start: () => Promise<void>;
  restart: () => Promise<void>;
}> {
  const socketPath = join(dir, "daemon.sock");
  const tokenFile = join(dir, "daemon.token");
  let state = { locked: false, sets: [] as boolean[] };
  let current: DaemonIpcServer | null = null;
  const start = async (): Promise<void> => {
    const fresh = { locked: false, sets: [] as boolean[] };
    state = fresh;
    current = new DaemonIpcServer({
      socketPath,
      tokenFile,
      handlers: {
        health: () => HEALTHY,
        ping: () => ({ ok: true }),
        probe: () => ({ locked: fresh.locked }),
        "screenLock.set": (params) => {
          fresh.locked = params["locked"] === true;
          fresh.sets.push(fresh.locked);
          return { ok: true, locked: fresh.locked };
        },
      },
    });
    await current.start();
  };
  const stop = async (): Promise<void> => {
    await current?.stop();
    current = null;
  };
  await start();
  cleanups.push(stop);
  return {
    socketPath,
    tokenFile,
    sets: () => [...state.sets],
    stop,
    start,
    restart: async () => {
      await stop();
      await start();
    },
  };
}

async function attachedTo(
  daemon: { socketPath: string; tokenFile: string },
  screenLockRetryMs: { firstMs: number; maxMs: number },
): Promise<{ client: AttachedDaemonClient; ipc: () => DaemonIpcClient }> {
  let ipc: DaemonIpcClient | undefined;
  const client = new AttachedDaemonClient({
    socketPath: daemon.socketPath,
    tokenFile: daemon.tokenFile,
    screenLockRetryMs,
    createClient: (options) => (ipc = new DaemonIpcClient(options)),
  });
  cleanups.push(() => client.detach());
  await client.connectAndVerify();
  return {
    client,
    ipc: () => {
      if (!ipc) throw new Error("No IPC client was made");
      return ipc;
    },
  };
}

describe("a locked PC whose daemon restarts", () => {
  it(
    "is still treated as locked once the desktop's next call reconnects",
    async () => {
      const root = await tempDir();
      const socketPath = join(root, "daemon.sock");
      const tokenFile = join(root, "daemon.token");
      const options = {
        dataDirOverride: join(root, "data"),
        socketPath,
        tokenFile,
        startIpcServer: true,
        skipBackgroundTimers: true,
      };
      let daemon = new AstraDaemon(options);
      cleanups.push(() => daemon.stop());
      await daemon.start();
      const client = new AttachedDaemonClient({
        socketPath,
        tokenFile,
        screenLockRetryMs: NO_RETRY_SOON,
      });
      cleanups.push(() => client.detach());
      await client.connectAndVerify();
      await expect(client.setScreenLocked(true)).resolves.toBe(true);

      await daemon.stop();
      daemon = new AstraDaemon(options);
      await daemon.start();

      // The command itself opens the new connection; the lock state goes ahead of it.
      const res = await client.call<{ matched: boolean; ok?: boolean; reply?: string }>(
        "voice.fastCommand",
        { utterance: "set a 2 minute timer for tea" },
      );
      expect(res.matched).toBe(true);
      expect(res.reply).toMatch(/while the screen is locked/);
      expect(res.ok).toBe(false);
      expect(daemon.getFastVoiceTimers()?.listActive()).toEqual([]);
    },
    testLimit(60_000),
  );

  it(
    "sends the lock state on a new connection ahead of the call that opened it",
    async () => {
      const daemon = await lockKeepingDaemon(await tempDir());
      const { client, ipc } = await attachedTo(daemon, NO_RETRY_SOON);
      await expect(client.setScreenLocked(true)).resolves.toBe(true);

      await daemon.restart();
      await settled(() => expect(ipc().isConnected()).toBe(false));
      expect(daemon.sets()).toEqual([]);

      await expect(client.call("probe")).resolves.toEqual({ locked: true });
      expect(daemon.sets()).toEqual([true]);
    },
    testLimit(15_000),
  );

  it(
    "is told again with no call from the desktop at all",
    async () => {
      const daemon = await lockKeepingDaemon(await tempDir());
      const { client } = await attachedTo(daemon, QUICK_RETRY);
      await expect(client.setScreenLocked(true)).resolves.toBe(true);

      await daemon.restart();
      await settled(() => expect(daemon.sets()).toEqual([true]));
      // Reopening the link sent it once; the retry that reopened it sent nothing more.
      await expect(client.call("ping")).resolves.toEqual({ ok: true });
      expect(daemon.sets()).toEqual([true]);
    },
    testLimit(15_000),
  );
});

describe("a lock state the daemon did not take", () => {
  it(
    "reaches the daemon once it is back",
    async () => {
      const daemon = await lockKeepingDaemon(await tempDir());
      const { client, ipc } = await attachedTo(daemon, QUICK_RETRY);

      await daemon.stop();
      await settled(() => expect(ipc().isConnected()).toBe(false));
      await expect(client.setScreenLocked(true)).resolves.toBe(false);
      // A few retries fail while it is away.
      await pause(150);
      await daemon.start();

      await settled(() => expect(daemon.sets()).toEqual([true]));
    },
    testLimit(15_000),
  );

  it(
    "gives way to a newer one, and the daemon never hears the older",
    async () => {
      const daemon = await lockKeepingDaemon(await tempDir());
      const { client, ipc } = await attachedTo(daemon, QUICK_RETRY);

      await daemon.stop();
      await settled(() => expect(ipc().isConnected()).toBe(false));
      await expect(client.setScreenLocked(true)).resolves.toBe(false);
      await expect(client.setScreenLocked(false)).resolves.toBe(false);
      await daemon.start();

      await settled(() => expect(daemon.sets()).toEqual([false]));
      await pause(QUICK_RETRY.maxMs * 2);
      expect(daemon.sets()).toEqual([false]);
    },
    testLimit(15_000),
  );
});

describe("a dropped link", () => {
  it(
    "is heard by the IPC client's disconnect listeners, and closing it on purpose is not",
    async () => {
      const daemon = await lockKeepingDaemon(await tempDir());
      const ipc = new DaemonIpcClient({
        socketPath: daemon.socketPath,
        tokenFile: daemon.tokenFile,
      });
      cleanups.push(() => ipc.close());
      let drops = 0;
      const stopListening = ipc.onDisconnect(() => {
        drops += 1;
      });

      await ipc.call("ping");
      await daemon.restart();
      await settled(() => expect(drops).toBe(1));
      expect(ipc.isConnected()).toBe(false);

      await ipc.call("ping");
      await ipc.close();
      // A round trip on another connection: a drop heard on close would have come by now.
      const other = new DaemonIpcClient({
        socketPath: daemon.socketPath,
        tokenFile: daemon.tokenFile,
      });
      cleanups.push(() => other.close());
      await other.call("ping");
      expect(drops).toBe(1);

      stopListening();
      await ipc.call("ping");
      await daemon.restart();
      await settled(() => expect(ipc.isConnected()).toBe(false));
      expect(drops).toBe(1);
    },
    testLimit(15_000),
  );

  it(
    "waits for the desktop's next call while the PC is unlocked, then tells the daemon first",
    async () => {
      const daemon = await lockKeepingDaemon(await tempDir());
      const { client, ipc } = await attachedTo(daemon, QUICK_RETRY);
      await expect(client.setScreenLocked(false)).resolves.toBe(true);

      await daemon.restart();
      await settled(() => expect(ipc().isConnected()).toBe(false));
      await pause(QUICK_RETRY.maxMs * 2);
      expect(daemon.sets()).toEqual([]);
      expect(ipc().isConnected()).toBe(false);

      await expect(client.call("probe")).resolves.toEqual({ locked: false });
      expect(daemon.sets()).toEqual([false]);
    },
    testLimit(15_000),
  );

  it(
    "is not opened again for a desktop that has detached",
    async () => {
      const daemon = await lockKeepingDaemon(await tempDir());
      const { client } = await attachedTo(daemon, QUICK_RETRY);
      await expect(client.setScreenLocked(true)).resolves.toBe(true);
      await client.detach();

      await daemon.restart();
      await pause(QUICK_RETRY.maxMs * 2);
      expect(daemon.sets()).toEqual([]);
      await expect(client.setScreenLocked(true)).resolves.toBe(false);
      expect(daemon.sets()).toEqual([]);
    },
    testLimit(15_000),
  );

  it(
    "opened by a retry is closed again when the desktop detached while it opened",
    async () => {
      let connectStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        connectStarted = resolve;
      });
      let finishConnect!: () => void;
      let closes = 0;
      const ipc = {
        getSocketPath: () => "unused",
        isConnected: () => false,
        connect: () => {
          connectStarted();
          return new Promise<void>((resolve) => {
            finishConnect = resolve;
          });
        },
        call: () => Promise.reject(new Error("Daemon IPC connection closed.")),
        onEvent: () => () => undefined,
        onReconnect: () => () => undefined,
        onDisconnect: () => () => undefined,
        registerReverseHandler: () => () => undefined,
        close: () => {
          closes += 1;
          return Promise.resolve();
        },
      } as unknown as DaemonIpcClient;
      const client = new AttachedDaemonClient({
        createClient: () => ipc,
        screenLockRetryMs: QUICK_RETRY,
      });

      await expect(client.setScreenLocked(true)).resolves.toBe(false);
      await started;
      await client.detach();
      expect(closes).toBe(1);

      finishConnect();
      await settled(() => expect(closes).toBe(2));
    },
    testLimit(15_000),
  );
});
