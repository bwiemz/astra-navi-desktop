import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopIdle } from "../src/core/idleCheck.ts";
import { OsContextEventBus } from "../src/core/osEventBus.ts";
import {
  BusError,
  DBUS_INTERFACE,
  DBUS_PATH,
  DBUS_SERVICE,
  SessionBus,
} from "../src/core/sessionBus.ts";
import { AttachedDaemonClient } from "../src/daemon/attachedClient.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { shouldRunPrivateBus, startPrivateBus } from "./helpers/privateBus.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * On Linux the desktop hears of no lock or unlock (Electron has no such events there), only of
 * sleep and wake, which it pushes as locked and unlocked. The daemon's OS bus reads the lock
 * itself, from the screen saver service, as KDE Plasma answers it. A pushed "unlocked" used to
 * override that reading for good: after one sleep and wake, a lock went unseen, and the PC's
 * commands ran behind the lock screen. Here a stand-in for KDE's screen saver, on a private
 * bus, answers the calls her reading makes over her own connection to the bus.
 */

const RUNS = shouldRunPrivateBus();

const cleanups: (() => Promise<unknown> | unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * KDE's screen saver, stood in for: GetActive says whether the lock screen is up. With
 * `idleTime`, it also reports the idle time, as GNOME and KDE do on X11.
 */
async function kdeScreenSaver(
  options: { idleTime?: boolean } = {},
): Promise<{ setLocked: (locked: boolean) => void; stopBus: () => Promise<void> }> {
  const bus = await startPrivateBus();
  cleanups.push(() => bus.stop());
  const before = process.env["DBUS_SESSION_BUS_ADDRESS"];
  process.env["DBUS_SESSION_BUS_ADDRESS"] = bus.address;
  cleanups.push(() => {
    // Set to undefined, process.env would hold the string "undefined".
    if (before === undefined) delete process.env["DBUS_SESSION_BUS_ADDRESS"];
    else process.env["DBUS_SESSION_BUS_ADDRESS"] = before;
  });

  const saver = await SessionBus.open(bus.address);
  cleanups.push(() => saver.close());
  const [taken] = await saver.call(DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE, "RequestName", "su", [
    "org.freedesktop.ScreenSaver",
    4, // DBUS_NAME_FLAG_DO_NOT_QUEUE
  ]);
  if (taken !== 1) throw new Error("The stand-in could not take org.freedesktop.ScreenSaver.");
  let locked = false;
  saver.serve("/org/freedesktop/ScreenSaver", (call) => {
    if (call.member === "GetActive") return { signature: "b", body: [locked] };
    // Seconds the lock has been on.
    if (call.member === "GetActiveTime") return { signature: "u", body: [locked ? 30 : 0] };
    // Milliseconds since the last input, on X11.
    if (call.member === "GetSessionIdleTime" && options.idleTime) {
      return { signature: "u", body: [4000] };
    }
    // KDE Plasma on Wayland does not give the idle time: only the lock can be read.
    throw new BusError("org.freedesktop.DBus.Error.NotSupported", `${call.member} is not served`);
  });
  return {
    setLocked: (next) => {
      locked = next;
    },
    stopBus: () => bus.stop(),
  };
}

describe.runIf(RUNS)("the lock on Linux, as the OS bus reads it", () => {
  it(
    "on X11, where the idle time is reported too, the lock is still read and a wake does not end it",
    async () => {
      const saver = await kdeScreenSaver({ idleTime: true });
      const bus = new OsContextEventBus({});
      const polled = async (): Promise<{ screenLocked: boolean; idleSeconds: number }> =>
        bus.pollOnce({ forceEmit: true });

      expect(await polled()).toMatchObject({ screenLocked: false, idleSeconds: 4 });
      saver.setLocked(true);
      expect(await polled()).toMatchObject({ screenLocked: true, idleSeconds: 4 });

      // A wake pushed while the lock screen is up does not take it away.
      bus.setScreenLocked(true);
      expect(bus.setScreenLocked(false).screenLocked).toBe(true);
      expect((await polled()).screenLocked).toBe(true);

      saver.setLocked(false);
      expect((await polled()).screenLocked).toBe(false);
    },
    testLimit(30_000),
  );

  it(
    "starts no program for it, and goes on over a new connection after the bus was restarted",
    async () => {
      const path = process.env["PATH"];
      cleanups.push(() => {
        process.env["PATH"] = path;
      });
      process.env["PATH"] = join(import.meta.dirname, "no-programs-here");
      const first = await kdeScreenSaver({ idleTime: true });
      expect(await desktopIdle()).toEqual({ idleMs: 4000, signal: "desktop", locked: false });
      first.setLocked(true);
      expect(await desktopIdle()).toEqual({ idleMs: 4000, signal: "desktop", locked: true });

      await first.stopBus();
      expect(await desktopIdle()).toEqual({ idleMs: null, signal: "none" });

      process.env["PATH"] = path;
      const second = await kdeScreenSaver();
      process.env["PATH"] = join(import.meta.dirname, "no-programs-here");
      expect(await desktopIdle()).toEqual({ idleMs: 0, signal: "screen-lock", locked: false });
      second.setLocked(true);
      expect(await desktopIdle()).toEqual({ idleMs: 30_000, signal: "screen-lock", locked: true });
    },
    testLimit(30_000),
  );

  it(
    "is still seen after the desktop pushed a sleep and a wake",
    async () => {
      const saver = await kdeScreenSaver();
      const bus = new OsContextEventBus({});
      const locked = async (): Promise<boolean> =>
        (await bus.pollOnce({ forceEmit: true })).screenLocked;

      expect(await locked()).toBe(false);
      saver.setLocked(true);
      expect(await locked()).toBe(true);
      saver.setLocked(false);
      expect(await locked()).toBe(false);

      // Sleep, then wake, as the desktop pushes them.
      expect(bus.setScreenLocked(true).screenLocked).toBe(true);
      expect(bus.setScreenLocked(false).screenLocked).toBe(false);
      expect(await locked()).toBe(false);

      saver.setLocked(true);
      expect(await locked()).toBe(true);
    },
    testLimit(30_000),
  );

  it(
    "is not ended by a wake while the lock screen is still up",
    async () => {
      const saver = await kdeScreenSaver();
      const bus = new OsContextEventBus({});
      saver.setLocked(true);
      expect((await bus.pollOnce({ forceEmit: true })).screenLocked).toBe(true);

      bus.setScreenLocked(true);
      // Waking shows the lock screen; it does not take it away.
      expect(bus.setScreenLocked(false).screenLocked).toBe(true);
      expect((await bus.pollOnce({ forceEmit: true })).screenLocked).toBe(true);

      saver.setLocked(false);
      expect((await bus.pollOnce({ forceEmit: true })).screenLocked).toBe(false);
    },
    testLimit(30_000),
  );

  it(
    "a sleep pushed while the screen saver says unlocked is still a lock",
    async () => {
      await kdeScreenSaver();
      const bus = new OsContextEventBus({});
      expect(bus.setScreenLocked(true).screenLocked).toBe(true);
      expect((await bus.pollOnce({ forceEmit: true })).screenLocked).toBe(true);
      expect(bus.setScreenLocked(false).screenLocked).toBe(false);
    },
    testLimit(30_000),
  );

  it(
    "the daemon refuses the PC's commands behind the lock screen after a sleep and a wake",
    async () => {
      const saver = await kdeScreenSaver();
      const root = await mkdtemp(join(tmpdir(), "astra-linux-lock-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const socketPath = join(root, "daemon.sock");
      const tokenFile = join(root, "daemon.token");
      // Timers live, as the app runs: the OS bus reads the screen saver itself only then.
      const daemon = new AstraDaemon({
        dataDirOverride: join(root, "data"),
        socketPath,
        tokenFile,
        startIpcServer: true,
        skipBackgroundTimers: false,
      });
      cleanups.push(() => daemon.stop());
      await daemon.start();
      const desktop = new AttachedDaemonClient({ socketPath, tokenFile });
      cleanups.push(() => desktop.detach());
      await desktop.connectAndVerify();
      const osBus = daemon.getOsEventBus();
      if (!osBus) throw new Error("Expected the daemon's OS bus");
      // Her poll runs every few seconds; a test asks it at once instead of waiting. A poll
      // already under way answers what it read before, so it is asked until it has read anew.
      const polledAs = (locked: boolean): Promise<void> =>
        vi.waitFor(
          async () => {
            expect((await osBus.pollOnce()).screenLocked).toBe(locked);
          },
          { timeout: 10_000, interval: 50 },
        );
      const teaTimer = (): Promise<{ matched: boolean; ok?: boolean; reply?: string }> =>
        desktop.call("voice.fastCommand", { utterance: "set a 2 minute timer for tea" });

      saver.setLocked(true);
      await polledAs(true);
      expect((await teaTimer()).ok).toBe(false);

      // He wakes the PC: the lock screen is still up.
      await expect(desktop.setScreenLocked(true)).resolves.toBe(true);
      await expect(desktop.setScreenLocked(false)).resolves.toBe(true);
      const afterWake = await teaTimer();
      expect(afterWake.ok).toBe(false);
      expect(afterWake.reply).toMatch(/while the screen is locked/);

      saver.setLocked(false);
      await polledAs(false);
      expect((await teaTimer()).ok).toBe(true);

      // He locks it again, by hand: the desktop pushes nothing on Linux.
      saver.setLocked(true);
      await polledAs(true);
      const lockedAgain = await teaTimer();
      expect(lockedAgain.ok).toBe(false);
      expect(lockedAgain.reply).toMatch(/while the screen is locked/);
      expect(daemon.getFastVoiceTimers()?.listActive()).toHaveLength(1);
    },
    testLimit(60_000),
  );
});

describe("the embedded desktop's wake (src/main/index.ts)", () => {
  it("takes the lock the OS bus still holds, not waking alone", async () => {
    const src = await readFile(join(import.meta.dirname, "../src/main/index.ts"), "utf8");
    const wake = src.indexOf("const onPowerWakeOrUnlock =");
    expect(wake).toBeGreaterThan(0);
    const body = src.slice(wake, src.indexOf("\n  };\n", wake));
    expect(body).toContain(
      "const busLocked = daemon?.getOsEventBus()?.setScreenLocked(false).screenLocked ?? false;",
    );
    expect(body).toContain("daemon?.setP6Locked(stillLocked || busLocked);");
    expect(body).not.toContain("daemon?.setP6Locked(stillLocked);");
  });
});
