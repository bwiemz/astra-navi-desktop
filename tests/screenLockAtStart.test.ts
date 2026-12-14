import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AttachedDaemonClient,
  attachOrStartDaemon,
  type StartableStoppableDaemon,
} from "../src/daemon/attachedClient.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  applyScreenLockAtStart,
  readScreenLockAtStart,
  type ScreenLockAtStartOptions,
} from "../src/main/screenLockAtStart.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * The desktop hears of the screen lock only when it changes. One that starts while the PC is
 * locked reads the lock once (Windows only), and one that starts unlocked tells an attached
 * daemon so, which may still hold the lock a desktop that crashed told it.
 */

const cleanups: (() => Promise<unknown> | unknown)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function never(what: string): () => void {
  return () => {
    throw new Error(`${what} was not expected here`);
  };
}

/** Calls of each action, for the cases with no daemon. */
function recorded(
  idleState: () => string,
  platform: NodeJS.Platform = "win32",
): { options: ScreenLockAtStartOptions; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    options: {
      platform,
      idleState,
      onLocked: () => calls.push("locked"),
      onUnlocked: () => calls.push("unlocked"),
      onLockEnded: () => calls.push("lock ended"),
      recheckMs: 1_000,
    },
  };
}

describe("reading the lock at start", () => {
  it("trusts Windows: locked, or not locked when active or idle", () => {
    expect(readScreenLockAtStart("win32", () => "locked")).toBe("locked");
    expect(readScreenLockAtStart("win32", () => "active")).toBe("unlocked");
    expect(readScreenLockAtStart("win32", () => "idle")).toBe("unlocked");
  });

  it("says unknown when Windows cannot answer", () => {
    expect(readScreenLockAtStart("win32", () => "unknown")).toBe("unknown");
    expect(
      readScreenLockAtStart("win32", () => {
        throw new TypeError("Invalid idle threshold, must be greater than 0");
      }),
    ).toBe("unknown");
  });

  it("does not ask macOS or Linux, whose answer at start cannot be trusted", () => {
    const idleState = vi.fn(() => "locked");
    for (const platform of ["darwin", "linux", "freebsd"] as const) {
      expect(readScreenLockAtStart(platform, idleState)).toBe("unknown");
    }
    expect(idleState).not.toHaveBeenCalled();
  });
});

describe("acting on the lock read at start", () => {
  it("tells the daemon unlocked once, and checks nothing again", () => {
    vi.useFakeTimers();
    const idleState = vi.fn(() => "active");
    const { options, calls } = recorded(idleState);
    expect(applyScreenLockAtStart(options).reading).toBe("unlocked");
    vi.advanceTimersByTime(10_000);
    expect(calls).toEqual(["unlocked"]);
    expect(idleState).toHaveBeenCalledTimes(1);
  });

  it("does nothing where it cannot tell", () => {
    vi.useFakeTimers();
    for (const platform of ["darwin", "linux"] as const) {
      const { options, calls } = recorded(() => "active", platform);
      expect(applyScreenLockAtStart(options).reading).toBe("unknown");
      vi.advanceTimersByTime(10_000);
      expect(calls).toEqual([]);
    }
    const { options, calls } = recorded(() => "unknown");
    applyScreenLockAtStart(options);
    vi.advanceTimersByTime(10_000);
    expect(calls).toEqual([]);
  });

  it("holds a lock read at start while Windows still says locked", () => {
    vi.useFakeTimers();
    let state = "locked";
    const { options, calls } = recorded(() => state);
    expect(applyScreenLockAtStart(options).reading).toBe("locked");
    expect(calls).toEqual(["locked"]);
    vi.advanceTimersByTime(5_000);
    // A reading that cannot answer does not end it either.
    state = "unknown";
    vi.advanceTimersByTime(5_000);
    expect(calls).toEqual(["locked"]);

    // A screen saver that ran without locking has ended: no unlock event comes for it.
    state = "active";
    vi.advanceTimersByTime(1_000);
    expect(calls).toEqual(["locked", "lock ended"]);
    vi.advanceTimersByTime(10_000);
    expect(calls).toEqual(["locked", "lock ended"]);
  });

  it("leaves it to the events once one comes", () => {
    vi.useFakeTimers();
    let state = "locked";
    const { options, calls } = recorded(() => state);
    const atStart = applyScreenLockAtStart(options);
    vi.advanceTimersByTime(2_000);
    // The unlock event did the unlocking; the re-check must not do it a second time.
    atStart.stop();
    state = "active";
    vi.advanceTimersByTime(10_000);
    expect(calls).toEqual(["locked"]);
    atStart.stop();
  });
});

describe("through the real attach path", () => {
  async function runningDaemon(): Promise<{
    daemon: AstraDaemon;
    socketPath: string;
    tokenFile: string;
  }> {
    const root = await mkdtemp(join(tmpdir(), "astra-lock-at-start-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const socketPath = join(root, "daemon.sock");
    const tokenFile = join(root, "daemon.token");
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      socketPath,
      tokenFile,
      startIpcServer: true,
      skipBackgroundTimers: true,
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();
    return { daemon, socketPath, tokenFile };
  }

  /** Attaches the way the desktop does; a daemon is running, so none may be started here. */
  async function desktopAttaches(daemon: {
    socketPath: string;
    tokenFile: string;
  }): Promise<AttachedDaemonClient> {
    const handle = await attachOrStartDaemon<StartableStoppableDaemon>({
      socketPath: daemon.socketPath,
      tokenFile: daemon.tokenFile,
      createEmbeddedDaemon: () => {
        throw new Error("A daemon is running: the desktop must attach to it.");
      },
    });
    if (handle.mode !== "attached") throw new Error("The desktop did not attach.");
    cleanups.push(() => handle.dispose());
    return handle.client;
  }

  function teaTimer(client: AttachedDaemonClient): Promise<{
    matched: boolean;
    ok?: boolean;
    reply?: string;
  }> {
    return client.call("voice.fastCommand", { utterance: "set a 2 minute timer for tea" });
  }

  it(
    "a desktop that starts while the PC is locked tells the daemon before it is asked anything",
    async () => {
      const running = await runningDaemon();
      const client = await desktopAttaches(running);
      // As index.ts wires it in attached mode: onLocked is what a lock event does, and that
      // sends the lock through the attached client.
      let told: Promise<boolean> | null = null;
      const atStart = applyScreenLockAtStart({
        platform: "win32",
        idleState: () => "locked",
        onLocked: () => {
          told = client.setScreenLocked(true);
        },
        onUnlocked: never("onUnlocked"),
        onLockEnded: never("onLockEnded"),
      });
      cleanups.push(() => atStart.stop());
      expect(atStart.reading).toBe("locked");
      await expect(told).resolves.toBe(true);

      const res = await teaTimer(client);
      expect(res.matched).toBe(true);
      expect(res.ok).toBe(false);
      expect(res.reply).toMatch(/while the screen is locked/);
      expect(running.daemon.getFastVoiceTimers()?.listActive()).toEqual([]);
    },
    testLimit(60_000),
  );

  it(
    "a lock left by a desktop that crashed is cleared when the next one starts unlocked",
    async () => {
      const running = await runningDaemon();
      const before = new AttachedDaemonClient({
        socketPath: running.socketPath,
        tokenFile: running.tokenFile,
      });
      await before.connectAndVerify();
      await expect(before.setScreenLocked(true)).resolves.toBe(true);
      // The old desktop goes without a word about the lock, as one that crashed does.
      await before.detach();

      const client = await desktopAttaches(running);
      // Until it is told, the daemon still holds the old desktop's lock.
      const stale = await teaTimer(client);
      expect(stale.ok).toBe(false);
      expect(stale.reply).toMatch(/while the screen is locked/);

      let told: Promise<boolean> | null = null;
      const atStart = applyScreenLockAtStart({
        platform: "win32",
        idleState: () => "active",
        onLocked: never("onLocked"),
        onUnlocked: () => {
          told = client.setScreenLocked(false);
        },
        onLockEnded: never("onLockEnded"),
      });
      cleanups.push(() => atStart.stop());
      expect(atStart.reading).toBe("unlocked");
      await expect(told).resolves.toBe(true);

      const res = await teaTimer(client);
      expect(res.matched).toBe(true);
      expect(res.ok).toBe(true);
      expect(running.daemon.getFastVoiceTimers()?.listActive()).toHaveLength(1);
    },
    testLimit(60_000),
  );
});

describe("the desktop's wiring (src/main/index.ts)", () => {
  it("reads the lock once its events are heard, before the window opens", async () => {
    const src = await readFile(join(import.meta.dirname, "../src/main/index.ts"), "utf8");
    const lastEvent = src.indexOf('powerMonitor.on("unlock-screen"');
    const reading = src.indexOf("lockAtStart = applyScreenLockAtStart({");
    const firstWindow = src.indexOf("createWindow(smokeFirstWindow");
    expect(lastEvent).toBeGreaterThan(0);
    expect(reading).toBeGreaterThan(lastEvent);
    expect(firstWindow).toBeGreaterThan(reading);

    const wiring = src.slice(reading, src.indexOf("});", reading));
    expect(wiring).toContain("powerMonitor.getSystemIdleState(");
    expect(wiring).toContain('onLocked: () => onPowerSleepOrLock("screen-locked", false)');
    expect(wiring).toContain("attachedClient.setScreenLocked(false)");
    expect(wiring).toContain("onLockEnded: () => onPowerWakeOrUnlock()");

    // Every lock, unlock, sleep and wake event ends the re-checks.
    for (const event of ["suspend", "lock-screen", "resume", "unlock-screen"]) {
      const at = src.indexOf(`powerMonitor.on("${event}", () => {`);
      expect(at, event).toBeGreaterThan(0);
      expect(src.slice(at, at + 120), event).toContain("lockAtStart?.stop();");
    }

    // The window does not exist yet when the lock is read: each page it loads is told then.
    const windowMade = src.indexOf("function createWindow(");
    const loaded = src.indexOf('window.webContents.on("did-finish-load", () => {', windowMade);
    expect(windowMade).toBeGreaterThan(0);
    expect(loaded).toBeGreaterThan(windowMade);
    expect(src.slice(loaded, loaded + 200)).toContain(
      'if (screenLocked && !window.isDestroyed()) window.webContents.send("stage:suspend", true);',
    );

    // A lock read at start is not new: the desktop starts no handoff for it.
    const sleep = src.indexOf("const onPowerSleepOrLock = (reason: string, handOff = true)");
    expect(sleep).toBeGreaterThan(0);
    expect(src.slice(sleep, sleep + 1500)).toContain("if (wasLocked || !handOff) return;");
  });
});
