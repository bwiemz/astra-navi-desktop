import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  actOnWindow,
  desktopLayout,
  kwinQueryScript,
  listWindows,
  PRIVATE_WINDOW_TITLE,
  reportFrontWindow,
  windowAt,
  type DesktopLayout,
  type DesktopRunner,
  type DesktopWindow,
} from "../src/core/desktop.ts";
import {
  CANONICAL_BANKING_WINDOW_TITLE_PATTERNS,
  CANONICAL_PRIVATE_APP_NAME_WORDS,
  CANONICAL_PRIVATE_APPS,
  CANONICAL_PRIVATE_WINDOW_TITLE_PATTERNS,
  isPrivateWindowTitle,
} from "../src/core/privacyDefaults.ts";
import { SessionBus } from "../src/core/sessionBus.ts";
import { isPrivate } from "../src/core/watch.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { startKwinStandIn, type FakeWindow, type KwinStandIn } from "./helpers/kwinStandIn.ts";
import { shouldRunPrivateBus, startPrivateBus, type PrivateBus } from "./helpers/privateBus.ts";
import { testLimit } from "./helpers/testLimit.ts";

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
const BANK: FakeWindow = {
  internalId: "{ff-3}",
  caption: "Accounts | Chase Online — canary-bank-55 — Mozilla Firefox",
  resourceClass: "firefox",
  pid: 4300,
  frameGeometry: { x: 0, y: 720, width: 900, height: 300 },
};
const VAULT: FakeWindow = {
  internalId: "{kp-4}",
  caption: "canary-vault-12.kdbx - KeePassXC",
  resourceClass: "org.keepassxc.KeePassXC",
  pid: 4400,
  frameGeometry: { x: 1000, y: 700, width: 800, height: 300 },
};
const INCOGNITO: FakeWindow = {
  internalId: "{ff-5}",
  caption: "canary-news-33 - Private Browsing — Mozilla Firefox",
  resourceClass: "firefox",
  pid: 4300,
};
const SIGN_IN: FakeWindow = {
  internalId: "{cr-6}",
  caption: "Sign in – canary-mail-8 – Chromium",
  resourceClass: "chromium",
  pid: 4600,
};
const ENCODED: FakeWindow = {
  internalId: "{ff-7}",
  caption: "canary-enc-4 private%20browsing",
  resourceClass: "firefox",
  pid: 4300,
};

const PRIVATE_WINDOWS = [BANK, VAULT, INCOGNITO, SIGN_IN, ENCODED];
const PRIVATE_CANARIES = [
  "canary-bank-55",
  "canary-vault-12",
  "canary-news-33",
  "canary-mail-8",
  "canary-enc-4",
];

describe("the KWin script's own private-window check", () => {
  /** Runs the in-KWin check, as the script carries it, on each app and title. */
  function kwinSaysPrivate(cases: readonly [string, string][]): boolean[] {
    let answered = "";
    const script = kwinQueryScript(
      `answer(${JSON.stringify(cases)}.map(function (c) { return privateWindow(c[0], c[1]); }));`,
      { bus: ":1.1", path: "/app/astranavi/WindowAnswer/x", mark: "m" },
    );
    const sandbox = createContext({
      callDBus: (
        _bus: string,
        _path: string,
        _iface: string,
        member: string,
        ...args: string[]
      ) => {
        if (member === "Answer") answered = args[1] ?? "";
      },
    });
    runInContext(script, sandbox);
    return JSON.parse(answered) as boolean[];
  }

  it("withholds every listed private program, private-browsing and banking title inside KWin, and never more than isPrivate would", () => {
    const listed: [string, string][] = [
      ...CANONICAL_PRIVATE_APPS.map((app): [string, string] => [app, "Untitled"]),
      ...CANONICAL_PRIVATE_APPS.map((app): [string, string] => [
        `org.example.${app.toUpperCase()}`,
        "Untitled",
      ]),
      ...CANONICAL_PRIVATE_APP_NAME_WORDS.map((word): [string, string] => [
        `com.example.${word}`,
        "Untitled",
      ]),
      ...CANONICAL_PRIVATE_WINDOW_TITLE_PATTERNS.map((pattern): [string, string] => [
        "firefox",
        `News — ${pattern} — Browser`,
      ]),
      ...CANONICAL_BANKING_WINDOW_TITLE_PATTERNS.map((pattern): [string, string] => [
        "firefox",
        `Accounts | ${pattern} — Browser`,
      ]),
      ["chromium", "Sign in – Google Accounts"],
      ["firefox", "news private%20browsing"],
      // Escaped twice, and next to a stray "%": undone as privacyDefaults.ts undoes them.
      ["firefox", "news %2570rivate browsing"],
      ["firefox", "50% Incogn%69to"],
      ["firefox", PRIVATE_WINDOW_TITLE],
    ];
    const ordinary: [string, string][] = [
      ["org.kde.kate", "notes.md — Kate"],
      ["zookeeper", "cluster"],
      ["Embankment Planner", "river bank survey"],
      ["firefox", "100% done — Browser"],
      ["org.kde.dolphin", "Downloads"],
    ];
    const all = [...listed, ...ordinary];
    const inKwin = kwinSaysPrivate(all);
    // Everything the lists name is withheld before it leaves KWin...
    expect(listed.filter((_, i) => !inKwin[i])).toEqual([]);
    // ...and nothing her own check would let through is withheld.
    expect(all.filter(([app, title], i) => inKwin[i] && !isPrivate({ app, title }, []))).toEqual(
      [],
    );
    expect(ordinary.filter((_, i) => inKwin[listed.length + i])).toEqual([]);
  });

  it("gives a private window a title every private-window check reads as private", () => {
    expect(isPrivateWindowTitle(PRIVATE_WINDOW_TITLE)).toBe(true);
    expect(isPrivate({ app: "org.kde.kate", title: PRIVATE_WINDOW_TITLE }, [])).toBe(true);
  });
});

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
  }, testLimit(30_000));

  it("keeps windows of another virtual desktop in the list, marked as not showing", async () => {
    // Above Kate in the pile and over the same spot, but on a desktop that is not showing.
    const away: FakeWindow = {
      ...KONSOLE,
      frameGeometry: { x: 0, y: 0, width: 900, height: 700 },
      onOtherDesktop: true,
    };
    kwin = await startKwinStandIn(bus.address, [KATE, away], { activeId: KATE.internalId });
    const dir = await scriptDir();
    const listed = await listWindows(dir, { env: kde() });
    expect(listed.map((w) => [w.app, w.minimized, w.otherWorkspace])).toEqual([
      ["org.kde.kate", false, undefined],
      ["org.kde.konsole", true, true],
    ]);
    const layout = await desktopLayout(dir, { env: kde() });
    expect(layout.windows.map((w) => w.otherWorkspace)).toEqual([undefined, true]);
    expect((await windowAt(dir, 100, 100, { env: kde() }))?.app).toBe("org.kde.kate");
    expect(kwin.printed).toEqual([]);
  }, testLimit(30_000));

  it("carries each window's client-area origin, and drops a window whose origin is not a number", async () => {
    const framed: FakeWindow = {
      ...KATE,
      clientGeometry: { x: 480, y: 224, width: 900, height: 672 },
    };
    kwin = await startKwinStandIn(bus.address, [framed, KONSOLE], { activeId: KATE.internalId });
    const dir = await scriptDir();
    const layout = await desktopLayout(dir, { env: kde() });
    expect(layout.windows.find((w) => w.id === KATE.internalId)).toMatchObject({
      clientX: 480,
      clientY: 224,
    });
    // KWin without a client geometry falls back to the frame's own corner.
    expect(layout.windows.find((w) => w.id === KONSOLE.internalId)).toMatchObject({
      clientX: 1000,
      clientY: 0,
    });
    kwin.stop();
    kwin = null;

    const bad: FakeWindow = {
      ...KATE,
      clientGeometry: { x: "a" as unknown as number, y: 0, width: 900, height: 700 },
    };
    kwin = await startKwinStandIn(bus.address, [bad, KONSOLE], { activeId: KONSOLE.internalId });
    const dropped = await desktopLayout(await scriptDir(), { env: kde() });
    expect(dropped.windows.map((w) => w.id)).toEqual([KONSOLE.internalId]);
  }, testLimit(30_000));

  it("replaces a private window's title inside KWin, so it never leaves it", async () => {
    kwin = await startKwinStandIn(bus.address, [KATE, ...PRIVATE_WINDOWS], {
      activeId: KATE.internalId,
    });
    const dir = await scriptDir();

    const asked = await Promise.allSettled([
      desktopLayout(dir, { env: kde() }),
      listWindows(dir, { env: kde() }),
      windowAt(dir, 1100, 800, { env: kde() }),
    ]);
    // Nothing of a private window left KWin, by any way out: printed or sent.
    const leftKwin = JSON.stringify([kwin.printed, kwin.sent]);
    expect(PRIVATE_CANARIES.filter((word) => leftKwin.includes(word))).toEqual([]);
    expect(kwin.printed).toEqual([]);
    const [layout, listed, onVault] = asked.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    }) as [DesktopLayout, DesktopWindow[], Awaited<ReturnType<typeof windowAt>>];
    expect(layout.windows.map((w) => [w.app, w.title])).toEqual([
      ["org.kde.kate", KATE.caption],
      ...PRIVATE_WINDOWS.map((w) => [w.resourceClass, PRIVATE_WINDOW_TITLE]),
    ]);
    expect(listed.map((w) => w.title)).toEqual([
      KATE.caption,
      ...PRIVATE_WINDOWS.map(() => PRIVATE_WINDOW_TITLE),
    ]);
    expect(onVault).toEqual({
      id: VAULT.internalId,
      app: "org.keepassxc.KeePassXC",
      title: PRIVATE_WINDOW_TITLE,
    });
    // What arrives is still read as private by every check of hers.
    expect(layout.windows.filter((w) => isPrivate(w, [])).map((w) => w.id)).toEqual(
      PRIVATE_WINDOWS.map((w) => w.internalId),
    );
  }, testLimit(30_000));

  it("the standing watch reports the window in front to her helper, prints nothing, and keeps private titles inside KWin", async () => {
    kwin = await startKwinStandIn(bus.address, [KATE, VAULT, BANK, { ...KONSOLE, broken: true }], {
      activeId: KATE.internalId,
    });
    const dir = await scriptDir();
    const helper = await SessionBus.open(bus.address);
    const seen: { title: string; app: string }[] = [];
    helper.serve("/Watch", (call) => {
      if (call.member === "Seen") seen.push(JSON.parse(String(call.body[0])) as never);
      return undefined;
    });
    try {
      const stop = await reportFrontWindow(dir, {
        bus: helper.uniqueName,
        path: "/Watch",
        interface: "moe.aichan.Watch",
      });
      await until(() => seen.length >= 1, "the first report");
      kwin.activate(VAULT.internalId);
      await until(() => seen.length >= 2, "the vault report");
      kwin.activate(KATE.internalId);
      kwin.rename(KATE.internalId, "Online Banking — canary-bank-77 — Kate");
      await until(() => seen.length >= 4, "the renamed report");
      // A window the script cannot describe: its error, which quotes the title, is dropped.
      kwin.activate(KONSOLE.internalId);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await stop();

      expect(kwin.printed).toEqual([]);
      expect(
        [...PRIVATE_CANARIES, "canary-bank-77", "canary-sapphire-91"].filter((word) =>
          sentText(kwin as KwinStandIn).includes(word),
        ),
      ).toEqual([]);
      expect(seen.map((s) => [s.app, s.title])).toEqual([
        ["org.kde.kate", KATE.caption],
        ["org.keepassxc.KeePassXC", PRIVATE_WINDOW_TITLE],
        ["org.kde.kate", KATE.caption],
        ["org.kde.kate", PRIVATE_WINDOW_TITLE],
      ]);
      expect(kwin.loadedNames()).toEqual([]);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      helper.close();
    }
  });

  it("a standing watch KWin turns down leaves no script behind", async () => {
    kwin = await startKwinStandIn(bus.address, [KATE], { refuseLoad: true });
    const dir = await scriptDir();
    await expect(
      reportFrontWindow(dir, { bus: ":1.1", path: "/Watch", interface: "moe.aichan.Watch" }),
    ).rejects.toThrow("The window manager would not take the request.");
    expect(await readdir(dir)).toEqual([]);
    expect(kwin.loadedNames()).toEqual([]);
  });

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
  }, testLimit(30_000));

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
  }, testLimit(30_000));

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
      expect(sentText(kwin)).not.toContain("canary-vault-12");
      expect(kwin.printed).toEqual([]);
      expect(timeline.entries()).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  }, 60_000);
});
