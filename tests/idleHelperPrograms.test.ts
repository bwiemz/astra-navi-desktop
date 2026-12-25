import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testLimit } from "./helpers/testLimit.ts";
import { ABSENT_PROGRAM_MS, unlessAbsent } from "../src/core/absentPrograms.ts";
import { desktopIdle, type DesktopIdle } from "../src/core/idleCheck.ts";
import { OsContextEventBus, type OsContextEventBusOptions } from "../src/core/osEventBus.ts";
import type { PlatformAdapter, PlatformAudioStream } from "../src/core/platform/adapter.ts";
import {
  PactlAudioChanges,
  type AudioChange,
  type AudioChanges,
} from "../src/core/platform/audioChanges.ts";
import { CallHushingMonitor, type CallHushingProbe } from "../src/core/voice/callHushing.ts";
import type { ActiveMicCaptureClient, CallHushingSignal } from "../src/shared/nativeVoiceIpc.ts";

/**
 * What she starts while nobody asks anything: some 150 programs a minute, most of them to read
 * again what had not changed. These hold how often each is asked now, and that nothing is seen
 * later than before once somebody is there.
 */

/** Sound events, told by hand. */
class ToldChanges implements AudioChanges {
  live = true;
  running = false;
  private readonly listeners = new Set<(change: AudioChange | null) => void>();
  onChange(listener: (change: AudioChange | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  tell(change: AudioChange | null): void {
    for (const listener of this.listeners) listener(change);
  }
  get listening(): number {
    return this.listeners.size;
  }
  start(): void {
    this.running = true;
  }
  stop(): void {
    this.running = false;
  }
}

function enoent(): Error {
  return Object.assign(new Error("spawn tool ENOENT"), { code: "ENOENT" });
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
  });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a program that is not installed", () => {
  it("is looked for once, and again after five minutes", async () => {
    const start = vi.fn(() => Promise.reject(enoent()));
    await expect(unlessAbsent("absent-tool", start)).rejects.toMatchObject({ code: "ENOENT" });
    vi.advanceTimersByTime(ABSENT_PROGRAM_MS - 1);
    await expect(unlessAbsent("absent-tool", start)).rejects.toMatchObject({ code: "ENOENT" });
    expect(start).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    await expect(unlessAbsent("absent-tool", () => Promise.resolve("there now"))).resolves.toBe(
      "there now",
    );
    await expect(unlessAbsent("absent-tool", () => Promise.resolve("still"))).resolves.toBe(
      "still",
    );
  });

  it("is looked for at once where the PATH is another", async () => {
    await expect(unlessAbsent("moved-tool", () => Promise.reject(enoent()))).rejects.toThrow();
    const path = process.env["PATH"];
    try {
      process.env["PATH"] = `${path}:/opt/moved`;
      await expect(unlessAbsent("moved-tool", () => Promise.resolve(1))).resolves.toBe(1);
    } finally {
      process.env["PATH"] = path;
    }
  });

  it("is not taken for absent because it failed or was slow", async () => {
    const start = vi.fn(() => Promise.reject(new Error("exit 1")));
    await expect(unlessAbsent("failing-tool", start)).rejects.toThrow("exit 1");
    await expect(unlessAbsent("failing-tool", start)).rejects.toThrow("exit 1");
    expect(start).toHaveBeenCalledTimes(2);
  });
});

describe("the call monitor's look at the microphones", () => {
  const CALL: ActiveMicCaptureClient = {
    appName: "Discord",
    source: "pipewire",
    corked: false,
  };

  class ToldProbe implements CallHushingProbe {
    readonly source = "pipewire";
    calls = 0;
    clients: ActiveMicCaptureClient[] = [];
    failed = false;
    probe(): Promise<ActiveMicCaptureClient[]> {
      this.calls += 1;
      return Promise.resolve([...this.clients]);
    }
  }

  function watched(changes: ToldChanges): { monitor: CallHushingMonitor; probe: ToldProbe } {
    const probe = new ToldProbe();
    return { monitor: new CallHushingMonitor({ probe, audioChanges: changes }), probe };
  }

  it("is taken twice a minute while sound events arrive, and every two seconds without them", async () => {
    const changes = new ToldChanges();
    const { monitor, probe } = watched(changes);
    monitor.start();
    expect(changes.running).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probe.calls).toBe(3); // at the start, after 30 s, after 60 s

    changes.live = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probe.calls).toBe(33);
    monitor.dispose();
    expect(changes.running).toBe(false);
    expect(changes.listening).toBe(0);
  });

  it("comes at once when a recording starts and when it ends", async () => {
    const changes = new ToldChanges();
    const { monitor, probe } = watched(changes);
    monitor.start();
    await vi.advanceTimersByTimeAsync(11_000);

    probe.clients = [CALL];
    changes.tell("recording");
    await vi.advanceTimersByTimeAsync(300); // her engage debounce, 250 ms
    expect(monitor.getSignal()).toMatchObject({ active: true, appName: "Discord" });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(monitor.isActive).toBe(true);
    probe.clients = [];
    changes.tell("recording");
    await vi.advanceTimersByTimeAsync(4_100); // her release hold, 4 s
    expect(monitor.isActive).toBe(false);
    monitor.dispose();
  });

  it("is never taken oftener than every two seconds, and never misses the last change", async () => {
    const changes = new ToldChanges();
    const { monitor, probe } = watched(changes);
    monitor.start();
    await vi.advanceTimersByTimeAsync(10_000);
    const before = probe.calls;
    for (let i = 0; i < 100; i += 1) {
      changes.tell("recording");
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(probe.calls - before).toBeLessThanOrEqual(6);

    probe.clients = [CALL];
    changes.tell("recording");
    await vi.advanceTimersByTimeAsync(2_300);
    expect(monitor.isActive).toBe(true);
    monitor.dispose();
  });

  it("is not taken for playback, and is taken again at the next poll when it failed", async () => {
    const changes = new ToldChanges();
    const { monitor, probe } = watched(changes);
    monitor.start();
    await vi.advanceTimersByTimeAsync(4_000);
    const before = probe.calls;
    changes.tell("playing");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(probe.calls).toBe(before);

    probe.failed = true;
    changes.tell("recording");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(probe.calls - before).toBeGreaterThanOrEqual(5);
    monitor.dispose();
  });
});

describe("the OS bus while nobody is there", () => {
  function desk(options: Partial<OsContextEventBusOptions> = {}): {
    bus: OsContextEventBus;
    asked: { idle: number; windows: number; sounds: number; games: number };
    now: {
      idle: DesktopIdle;
      app: string;
      title: string;
      streams: PlatformAudioStream[];
      whileListening: (() => void) | null;
      whileLooking: (() => void) | null;
    };
  } {
    const asked = { idle: 0, windows: 0, sounds: 0, games: 0 };
    const now = {
      idle: { idleMs: 0, signal: "desktop", locked: false } as DesktopIdle,
      app: "kate",
      title: "notes.txt",
      streams: [{ id: "1", app: "mpv", mediaName: "song" }] as PlatformAudioStream[],
      whileListening: null as (() => void) | null,
      whileLooking: null as (() => void) | null,
    };
    const adapter = {
      windowManager: {
        layout: () => {
          asked.windows += 1;
          now.whileLooking?.();
          return Promise.resolve({
            width: 1,
            height: 1,
            windows: [{ app: now.app, title: now.title, active: true, minimized: false }],
          });
        },
      },
      gameDetector: {
        activeFullscreenGame: () => {
          asked.games += 1;
          return Promise.resolve("A Game");
        },
      },
      audioLoopback: {
        listStreams: () => {
          asked.sounds += 1;
          const streams = [...now.streams];
          now.whileListening?.();
          return Promise.resolve(streams);
        },
      },
    } as unknown as PlatformAdapter;
    const bus = new OsContextEventBus({
      adapter,
      inGame: () => null,
      desktopIdleFn: () => {
        asked.idle += 1;
        return Promise.resolve({ ...now.idle });
      },
      ...options,
    });
    return { bus, asked, now };
  }

  const AWAY: DesktopIdle = { idleMs: 600_000, signal: "desktop", locked: false };

  it("looks at the windows every thirty seconds, not every three, and at once when he is back", async () => {
    const { bus, asked, now } = desk();
    bus.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked.windows).toBe(21);

    now.idle = AWAY;
    await vi.advanceTimersByTimeAsync(3_000);
    const before = { ...asked };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked.idle - before.idle).toBe(20);
    expect(asked.windows - before.windows).toBe(2);
    expect(bus.current()).toMatchObject({ activeApp: "kate", windowTitle: "notes.txt" });

    now.app = "firefox";
    now.title = "weather";
    now.idle = { idleMs: 0, signal: "desktop", locked: false };
    await vi.advanceTimersByTimeAsync(3_000);
    expect(bus.current()).toMatchObject({ activeApp: "firefox", idleSeconds: 0 });
    bus.dispose();
  });

  it("sees a lock and an unlock at the next poll, and reads less while it is locked", async () => {
    const { bus, asked, now } = desk();
    bus.start();
    await vi.advanceTimersByTimeAsync(6_000);
    now.idle = { idleMs: 0, signal: "screen-lock", locked: true };
    await vi.advanceTimersByTimeAsync(3_000);
    expect(bus.current().screenLocked).toBe(true);
    const before = { ...asked };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked.windows - before.windows).toBe(2);
    expect(asked.sounds - before.sounds).toBe(2);

    now.idle = { idleMs: 0, signal: "screen-lock", locked: false };
    now.app = "firefox";
    await vi.advanceTimersByTimeAsync(3_000);
    expect(bus.current()).toMatchObject({ screenLocked: false, activeApp: "firefox" });
    bus.dispose();
  });

  it("goes on listening every three seconds while he is away without sound events", async () => {
    const { bus, asked, now } = desk();
    now.idle = AWAY;
    bus.start();
    await vi.advanceTimersByTimeAsync(3_000);
    const before = asked.sounds;
    now.streams = [{ id: "2", app: "Discord", mediaName: "call", capturing: true }];
    await vi.advanceTimersByTimeAsync(3_000);
    expect(bus.current()).toMatchObject({ micCaptureActive: true, callAppName: "Discord" });
    expect(asked.sounds - before).toBe(1);
    bus.dispose();
  });

  it("listens only when a sound changed while sound events arrive, also with somebody there", async () => {
    const changes = new ToldChanges();
    const { bus, asked, now } = desk({ audioChanges: changes });
    bus.start();
    await vi.advanceTimersByTimeAsync(3_000);
    const before = asked.sounds;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked.sounds - before).toBe(2);

    now.streams = [{ id: "3", app: "vlc", mediaName: "film" }];
    changes.tell("playing");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(bus.current().activeAudioStreams).toMatchObject([{ app: "vlc" }]);

    changes.live = false;
    const without = asked.sounds;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(asked.sounds - without).toBe(10);
    bus.dispose();
    expect(changes.listening).toBe(0);
  });

  it("does not keep what it heard while a sound was changing", async () => {
    const changes = new ToldChanges();
    const { bus, now } = desk({ audioChanges: changes });
    bus.start();
    await vi.advanceTimersByTimeAsync(3_000);
    now.whileListening = () => {
      now.whileListening = null;
      now.streams = [{ id: "4", app: "vlc", mediaName: "film" }];
      changes.tell("playing");
    };
    changes.tell("playing");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(bus.current().activeAudioStreams).toMatchObject([{ app: "mpv" }]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(bus.current().activeAudioStreams).toMatchObject([{ app: "vlc" }]);
    bus.dispose();
  });

  it("does not believe a first silence for thirty seconds: the look may have failed", async () => {
    const changes = new ToldChanges();
    const { bus, asked, now } = desk({ audioChanges: changes });
    const playing = now.streams;
    now.streams = [];
    bus.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(bus.current().activeAudioStreams).toBeUndefined();
    now.streams = playing;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(bus.current().activeAudioStreams).toMatchObject([{ app: "mpv" }]);

    now.streams = [];
    changes.tell("playing");
    await vi.advanceTimersByTimeAsync(6_000);
    const before = asked.sounds;
    await vi.advanceTimersByTimeAsync(24_000);
    expect(asked.sounds).toBe(before);
    bus.dispose();
  });

  it("hides a window whose program is excluded while it goes on with an earlier look", async () => {
    const { bus, asked, now } = desk();
    now.idle = AWAY;
    bus.start();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(bus.current().activeApp).toBe("kate");
    const before = asked.windows;
    bus.setExclusionPolicy({
      isExcluded: (target: { app?: string }) => target.app === "kate",
    } as unknown as NonNullable<OsContextEventBusOptions["exclusionPolicy"]>);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(asked.windows).toBe(before);
    expect(bus.current()).toMatchObject({
      activeApp: "",
      windowTitle: "",
      privacyRedacted: true,
    });
    bus.dispose();
  });

  it("hides a window that was excluded while the look was going on", async () => {
    const { bus, now } = desk();
    now.whileListening = () => {
      bus.setExclusionPolicy({
        isExcluded: (target: { app?: string }) => target.app === "kate",
      } as unknown as NonNullable<OsContextEventBusOptions["exclusionPolicy"]>);
    };
    expect(await bus.pollOnce()).toMatchObject({ activeApp: "", privacyRedacted: true });
    bus.dispose();
  });

  it("looks anew when it is asked outside its timer", async () => {
    const { bus, asked, now } = desk();
    now.idle = AWAY;
    bus.start();
    await vi.advanceTimersByTimeAsync(3_000);
    const before = { ...asked };
    now.app = "firefox";
    expect((await bus.pollOnce()).activeApp).toBe("firefox");
    expect(asked.windows - before.windows).toBe(1);
    expect(asked.sounds - before.sounds).toBe(1);
    bus.dispose();
  });

  it("keeps a lock that was pushed while it was looking", async () => {
    const { bus, now } = desk();
    now.whileLooking = () => {
      now.whileLooking = null;
      bus.setScreenLocked(true);
    };
    expect((await bus.pollOnce()).screenLocked).toBe(true);
    bus.dispose();
  });

  it("asks the graphics card about games only where nothing else tells", async () => {
    const told = desk();
    expect(await told.bus.pollOnce()).toMatchObject({ gamingActive: false, gameKnown: true });
    expect(told.asked.games).toBe(0);
    told.bus.dispose();

    const alone = desk({ inGame: undefined });
    expect(await alone.bus.pollOnce()).toMatchObject({ gamingActive: true, gameName: "A Game" });
    expect(alone.asked.games).toBe(1);
    alone.bus.dispose();
  });

  it("holds a call for as long as the call monitor does, not for thirty seconds", async () => {
    let signal: CallHushingSignal = { active: false, source: "none", detectedAtMs: Date.now() };
    const { bus, now } = desk({ callHushingSignal: () => signal });
    now.streams = [];
    bus.start();
    signal = { active: true, source: "pipewire", appName: "zoom", detectedAtMs: Date.now() };
    bus.updateCallHushing(signal);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(bus.current()).toMatchObject({ micCaptureActive: true, callAppName: "zoom" });

    signal = { active: false, source: "none", detectedAtMs: Date.now() };
    bus.updateCallHushing(signal);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(bus.current().micCaptureActive).toBe(false);
    bus.dispose();
  });
});

describe.runIf(process.platform !== "win32")("the programs themselves", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  /** A shell script that stands in for the program `name`. */
  async function standIn(script: string, name = "pactl"): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "astra-stand-in-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, name);
    await writeFile(file, `#!/bin/sh\n${script}\n`);
    await chmod(file, 0o755);
    return file;
  }

  it("ask xprintidle on X11, and not on Wayland, where it counts only what X11 programs got", async () => {
    vi.useRealTimers();
    const file = await standIn("echo 5000", "xprintidle");
    cleanups.push(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv("PATH", `${dirname(file)}${delimiter}${process.env["PATH"] ?? ""}`);
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", `unix:path=${join(dirname(file), "no-bus")}`);
    vi.stubEnv("DISPLAY", undefined);
    vi.stubEnv("WAYLAND_DISPLAY", undefined);
    vi.stubEnv("XDG_SESSION_TYPE", "x11");
    expect(await desktopIdle()).toEqual({ idleMs: 5000, signal: "desktop" });
    vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
    expect(await desktopIdle()).toEqual({ idleMs: null, signal: "none" });
  });

  it("tell recording from playing, pass over the rest, and end with stop()", async () => {
    vi.useRealTimers();
    const file = await standIn(
      [
        'test "$1" = subscribe || exit 1',
        'test "$LC_ALL" = C || exit 1',
        "echo \"Event 'new' on client #70\"",
        "echo \"Event 'change' on sink #1\"",
        "printf \"Event 'new' on source-\"",
        "sleep 0.1",
        'printf "output #71\\n"',
        "echo \"Event 'remove' on sink-input #60\"",
        "exec sleep 60",
      ].join("\n"),
    );
    const changes = new PactlAudioChanges({ command: [file, "subscribe"] });
    const heard: (AudioChange | null)[] = [];
    changes.onChange((change) => heard.push(change));
    changes.start();
    expect(changes.live).toBe(false);
    await vi.waitFor(() => expect(heard).toEqual(["recording", "playing", null]), {
      timeout: 10_000,
    });
    expect(changes.live).toBe(true);
    changes.stop();
    expect(changes.live).toBe(false);
  });

  it("are not live where the program ends at once, is not there or cannot be started", async () => {
    vi.useRealTimers();
    const file = await standIn("exit 1");
    for (const command of [file, `${file}-missing`, join(file, "missing")]) {
      const changes = new PactlAudioChanges({ command: [command, "subscribe"] });
      const heard: (AudioChange | null)[] = [];
      changes.onChange((change) => heard.push(change));
      changes.start();
      await new Promise((done) => setTimeout(done, 2_500));
      expect(changes.live).toBe(false);
      expect(heard).toEqual([]);
      changes.stop();
    }
  }, testLimit(20_000));

  it("are looked for again after five minutes where there is none, after one where it ended", async () => {
    vi.useRealTimers();
    const ended = await standIn("exit 1");
    const timers = vi.spyOn(globalThis, "setTimeout");
    cleanups.push(() => timers.mockRestore());
    for (const [command, again] of [
      [`${ended}-missing`, ABSENT_PROGRAM_MS],
      [ended, 60_000],
    ] as const) {
      timers.mockClear();
      const changes = new PactlAudioChanges({ command: [command, "subscribe"] });
      changes.start();
      await vi.waitFor(() => expect(timers.mock.calls.map(([, ms]) => ms)).toContain(again), {
        timeout: 10_000,
      });
      changes.stop();
    }
  });

  /** Whether the process `pid` still runs: one that ended and waits to be read does not. */
  async function runs(pid: number): Promise<boolean> {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => null);
    return stat !== null && !/\) Z /.test(stat);
  }

  const canEndWithHer =
    process.platform === "linux" &&
    spawnSync("setpriv", ["--pdeathsig", "TERM", "true"]).status === 0;

  it.runIf(canEndWithHer).each([
    { how: "is killed", end: "process.kill(process.pid, 'SIGKILL')" },
    { how: "exits without stop()", end: "process.exit(0)" },
  ])("end with her when she $how, and not before", async ({ end }) => {
    vi.useRealTimers();
    // Silent, as on a PC without a sound: writing nothing, it does not notice a closed pipe.
    const file = await standIn('echo "$$" > "$0.pid"\nexec sleep 60');
    const module = new URL("../src/core/platform/audioChanges.ts", import.meta.url).href;
    const her = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { PactlAudioChanges } from ${JSON.stringify(module)};
         new PactlAudioChanges({ command: [${JSON.stringify(file)}, "subscribe"] }).start();
         process.stdin.once("data", () => { ${end}; });`,
      ],
      { stdio: ["pipe", "ignore", "ignore"] },
    );
    cleanups.push(() => void her.kill("SIGKILL"));
    let pid = 0;
    await vi.waitFor(
      async () => {
        pid = Number(await readFile(`${file}.pid`, "utf8"));
        expect(pid).toBeGreaterThan(0);
      },
      { timeout: 15_000 },
    );
    cleanups.push(async () => {
      if (await runs(pid)) process.kill(pid, "SIGKILL");
    });
    await new Promise((done) => setTimeout(done, 300));
    expect(await runs(pid)).toBe(true);
    her.stdin.write("end");
    await vi.waitFor(async () => expect(await runs(pid)).toBe(false), { timeout: 10_000 });
  });

  it.each([
    { where: "there is no setpriv", script: null },
    { where: "it does not know the option", script: "exit 1" },
  ])("run all the same where $where", async ({ script }) => {
    vi.useRealTimers();
    const file = await standIn("echo \"Event 'new' on sink-input #60\"\nexec /bin/sleep 60");
    if (script !== null) {
      await writeFile(join(dirname(file), "setpriv"), `#!/bin/sh\n${script}\n`);
      await chmod(join(dirname(file), "setpriv"), 0o755);
    }
    await symlink("/bin/sh", join(dirname(file), "sh"));
    cleanups.push(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv("PATH", dirname(file));
    const changes = new PactlAudioChanges({ command: ["pactl", "subscribe"] });
    const heard: (AudioChange | null)[] = [];
    changes.onChange((change) => heard.push(change));
    changes.start();
    await vi.waitFor(() => expect(heard).toContain("playing"), { timeout: 10_000 });
    changes.stop();
  });
});
