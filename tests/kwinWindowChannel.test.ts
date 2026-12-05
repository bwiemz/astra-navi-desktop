import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  actOnWindow,
  desktopLayout,
  listWindows,
  windowAt,
  type DesktopRunner,
} from "../src/core/desktop.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { startKwinStandIn, type FakeWindow, type KwinStandIn } from "./helpers/kwinStandIn.ts";
import { shouldRunPrivateBus, startPrivateBus, type PrivateBus } from "./helpers/privateBus.ts";

/**
 * How she reads windows on KDE: KWin runs a script of hers, and the answer must reach her
 * without passing through any log. These run her real code and the real script text
 * against KWin stood in for on a session bus of the tests' own (tests/helpers/kwinStandIn.ts
 * records every print, console call and uncaught error, which is what real KWin would log).
 */

const KATE: FakeWindow = {
  internalId: "{kate-1}",
  caption: "plan for canary-ruby-7f3a.md — Kate",
  resourceClass: "org.kde.kate",
  pid: 4100,
  frameGeometry: { x: 0, y: 0, width: 900, height: 700 },
};
const KONSOLE: FakeWindow = {
  internalId: "{konsole-2}",
  caption: "canary-sapphire-91 : bash — Konsole",
  resourceClass: "org.kde.konsole",
  pid: 4200,
  frameGeometry: { x: 1000, y: 0, width: 800, height: 600 },
};
const VAULT: FakeWindow = {
  internalId: "{kp-4}",
  caption: "canary-vault-12.kdbx - KeePassXC",
  resourceClass: "org.keepassxc.KeePassXC",
  pid: 4400,
  frameGeometry: { x: 1000, y: 700, width: 800, height: 300 },
};
describe.runIf(shouldRunPrivateBus())("reading windows from KWin over the session bus", () => {
  let bus: PrivateBus;
  let kwin: KwinStandIn | null = null;
  const dirs: string[] = [];
  const saved: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_CURRENT_DESKTOP",
    "XDG_SESSION_TYPE",
    "HYPRLAND_INSTANCE_SIGNATURE",
    "SWAYSOCK",
  ];

  beforeAll(async () => {
    bus = await startPrivateBus();
    // Anything that would use the session bus from the environment (the daemon, the
    // `dbus-send` the watch is loaded with) reaches this one, never the user's own.
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    process.env["DBUS_SESSION_BUS_ADDRESS"] = bus.address;
    process.env["XDG_CURRENT_DESKTOP"] = "KDE";
    process.env["XDG_SESSION_TYPE"] = "wayland";
    delete process.env["HYPRLAND_INSTANCE_SIGNATURE"];
    delete process.env["SWAYSOCK"];
  });

  afterAll(async () => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = saved[key];
    }
    await bus?.stop();
  });

  afterEach(async () => {
    kwin?.stop();
    kwin = null;
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  const kde = (): NodeJS.ProcessEnv => ({
    XDG_CURRENT_DESKTOP: "KDE",
    XDG_SESSION_TYPE: "wayland",
    DBUS_SESSION_BUS_ADDRESS: bus.address,
  });

  async function scriptDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "astra-kwin-scripts-"));
    dirs.push(dir);
    return dir;
  }

  async function until(check: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  const sentText = (stand: KwinStandIn): string => JSON.stringify(stand.sent);

  it("hands the answer straight back to her and prints nothing from a window", async () => {
    kwin = await startKwinStandIn(bus.address, [KATE, KONSOLE], { activeId: KATE.internalId });
    const dir = await scriptDir();

    const listed = await listWindows(dir, { env: kde() }).catch((error: unknown) => error);
    const layout = await desktopLayout(dir, { env: kde() }).catch((error: unknown) => error);
    const hit = await windowAt(dir, 1200, 100, { env: kde() }).catch((error: unknown) => error);
    const acted = await actOnWindow(dir, KONSOLE.internalId, "minimize", { env: kde() }).catch(
      (error: unknown) => error,
    );

    // Nothing reached KWin's log: no print, no console line, no uncaught error.
    expect(kwin.printed).toEqual([]);
    expect(listed).toEqual([
      {
        id: KATE.internalId,
        title: KATE.caption,
        app: "org.kde.kate",
        active: true,
        minimized: false,
      },
      {
        id: KONSOLE.internalId,
        title: KONSOLE.caption,
        app: "org.kde.konsole",
        active: false,
        minimized: false,
      },
    ]);
    expect(layout).toMatchObject({
      width: 1920,
      height: 1080,
      windows: [
        { id: KATE.internalId, title: KATE.caption, pid: 4100, x: 0, width: 900 },
        { id: KONSOLE.internalId, title: KONSOLE.caption, pid: 4200, x: 1000 },
      ],
    });
    expect(hit).toEqual({ id: KONSOLE.internalId, app: "org.kde.konsole", title: KONSOLE.caption });
    expect(acted).toBe(true);
    expect(kwin.windows().find((w) => w.internalId === KONSOLE.internalId)?.minimized).toBe(true);
    // Each answer went to her own connection, to the object of that one question.
    expect(kwin.sent.map((call) => call.member)).toEqual(["Answer", "Answer", "Answer", "Answer"]);
    expect(new Set(kwin.sent.map((call) => call.destination)).size).toBe(4);
    // Every script was unloaded and its file deleted.
    expect(kwin.loadedNames()).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
    expect(kwin.scripts).toHaveLength(4);
    for (const script of kwin.scripts) expect(script).not.toMatch(/\bprint\s*\(|console\./);
  }, 30_000);

  it("takes no answer from anyone but KWin, even one that knows the question's mark", async () => {
    kwin = await startKwinStandIn(bus.address, [KATE], { activeId: KATE.internalId, mode: "hold" });
    const dir = await scriptDir();
    const pending = listWindows(dir, { env: kde() });
    await until(() => (kwin?.sent.length ?? 0) >= 1, "KWin's answer");
    const real = kwin.sent[0];
    if (!real) throw new Error("expected KWin's answer");

    // Another program of the user's, which read the script and so knows where and what.
    const forged = JSON.stringify([
      { id: "x", title: "FORGED", app: "evil", active: true, minimized: false },
    ]);
    const forgery = await new Promise<string>((resolve) => {
      execFile(
        "dbus-send",
        [
          `--bus=${bus.address}`,
          "--print-reply",
          `--dest=${real.destination}`,
          real.path,
          `${real.iface}.Answer`,
          `string:${real.args[0] ?? ""}`,
          `string:${forged}`,
        ],
        (error, stdout, stderr) => resolve(error ? `${stdout}${stderr}` : `accepted: ${stdout}`),
      );
    });
    expect(forgery).toContain("org.freedesktop.DBus.Error.AccessDenied");

    kwin.release();
    expect(await pending).toEqual([
      {
        id: KATE.internalId,
        title: KATE.caption,
        app: "org.kde.kate",
        active: true,
        minimized: false,
      },
    ]);
  }, 30_000);

  it("a KWin that does not answer, or whose script fails, is an error with nothing printed or left behind", async () => {
    kwin = await startKwinStandIn(bus.address, [KATE], { mode: "drop" });
    const dir = await scriptDir();
    await expect(listWindows(dir, { env: kde() })).rejects.toThrow(
      "The window manager did not answer.",
    );
    expect(kwin.loadedNames()).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
    kwin.stop();

    // A window KWin cannot describe makes the script throw, with an error that quotes the
    // window: its text is neither passed on nor printed, and she hears at once that it failed.
    kwin = await startKwinStandIn(bus.address, [KATE, { ...KONSOLE, broken: true }]);
    const failed = await desktopLayout(dir, { env: kde() }).catch((error: unknown) => error);
    expect(kwin.printed).toEqual([]);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toBe("The window manager could not answer.");
    expect(sentText(kwin)).not.toContain("canary-sapphire-91");
    expect(kwin.sent.map((call) => [call.member, call.args.length])).toEqual([["Failed", 1]]);
    expect(kwin.loadedNames()).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  }, 30_000);

  it("with no KWin on the bus, or no bus at all, falls back to the next backend and hands nothing over", async () => {
    const dir = await scriptDir();
    const programs: string[] = [];
    const atspi: DesktopRunner = async (program) => {
      programs.push(program);
      if (program !== "python3") throw new Error(`${program} is not here`);
      return JSON.stringify({
        width: 1280,
        height: 800,
        windows: [
          {
            id: "atspi:1:0",
            title: "notes",
            app: "kate",
            active: true,
            minimized: false,
            pid: 1,
            fullScreen: false,
            dialog: false,
            x: 0,
            y: 0,
            width: 10,
            height: 10,
          },
        ],
      });
    };
    for (const env of [kde(), { XDG_CURRENT_DESKTOP: "KDE", XDG_SESSION_TYPE: "wayland" }]) {
      expect(await listWindows(dir, { env, runner: atspi })).toEqual([
        { id: "atspi:1:0", title: "notes", app: "kate", active: true, minimized: false },
      ]);
    }
    expect(programs).toEqual(["python3", "python3"]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("the daemon's screen timeline reads the focused window from KWin with nothing written to a log", async () => {
    kwin = await startKwinStandIn(bus.address, [KONSOLE, KATE, VAULT], {
      activeId: KATE.internalId,
    });
    const dataDir = await scriptDir();
    // No window probe: the daemon asks the desktop itself, as it does for the user.
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      const enable = daemon.getRegisteredRpcHandler("connectors.enable");
      if (!enable) throw new Error("connectors.enable is not registered");
      await enable(
        { kind: "screen_timeline", scopePromptConfirmed: true },
        { emitEvent: () => undefined },
      );
      const timeline = daemon.getScreenTimeline();
      if (!timeline) throw new Error("expected the screen timeline");

      const first = await timeline.observeOnce();
      expect(kwin.printed).toEqual([]);
      expect(first).toBe("recorded");
      expect(timeline.entries().map((e) => `${e.app}: ${e.title}`)).toEqual([
        `org.kde.kate: ${KATE.caption}`,
      ]);

      kwin.activate(VAULT.internalId);
      expect(await timeline.observeOnce()).toBe("skipped");
      expect(kwin.printed).toEqual([]);
      expect(timeline.entries()).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  }, 60_000);
});
