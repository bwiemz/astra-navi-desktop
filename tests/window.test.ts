import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { helperScript } from "../src/main/kwin.ts";
import { oneAtATime } from "../src/main/once.ts";
import {
  type Box,
  WINDOW_COMPACT,
  WINDOW_EXPANDED,
  WINDOW_LOG,
  fitWindow,
  placeByCorner,
  resizeAboutCorner,
  resizeAboutTopRight,
} from "../src/shared/ipc.ts";
import type { IpcMainHandler } from "./helpers/electronStandIn.ts";

describe("the size her window takes", () => {
  it("is the layout's own size where the screen has room for it", () => {
    expect(fitWindow(WINDOW_LOG, { width: 1920, height: 1036 })).toEqual(WINDOW_LOG);
  });

  it("is shortened to fit a short screen, less a margin", () => {
    expect(fitWindow(WINDOW_EXPANDED, { width: 1366, height: 728 })).toEqual({
      width: WINDOW_EXPANDED.width,
      height: 704,
    });
  });

  it("is narrowed to fit a narrow screen", () => {
    expect(fitWindow(WINDOW_LOG, { width: 720, height: 1280 }).width).toBe(696);
  });

  it("is never smaller than she is, however little room there is", () => {
    expect(fitWindow(WINDOW_EXPANDED, { width: 200, height: 200 })).toEqual(WINDOW_COMPACT);
  });
});

describe("telling the window when a setting changes", () => {
  it("calls the listener on every change, after the new value is in place", async () => {
    const folder = await mkdtemp(join(tmpdir(), "aichan-config-"));
    try {
      const config = new ConfigStore(join(folder, "config.json"));
      const seen: boolean[] = [];
      config.onChange = () => seen.push(config.value.doNotDisturb);
      await config.update({ doNotDisturb: true });
      await config.update({ doNotDisturb: false });
      expect(seen).toEqual([true, false]);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

const SCREEN: Box = { x: 0, y: 0, width: 2560, height: 1396 };
const inside = (box: Box, area: Box): boolean =>
  box.x >= area.x &&
  box.y >= area.y &&
  box.x + box.width <= area.x + area.width &&
  box.y + box.height <= area.y + area.height;

describe("where her window goes when it grows", () => {
  it("keeps its bottom-right corner where there is room", () => {
    expect(placeByCorner({ right: 2540, bottom: 1380 }, WINDOW_LOG, SCREEN)).toEqual({
      x: 1780,
      y: 560,
      ...WINDOW_LOG,
    });
  });

  // She was dragged to the left edge: the log panel is 760 wide and would open off the screen.
  it("moves in from the left edge just far enough to be whole", () => {
    const placed = placeByCorner({ right: 300, bottom: 1380 }, WINDOW_LOG, SCREEN);
    expect(placed).toEqual({ x: 0, y: 560, ...WINDOW_LOG });
    expect(inside(placed, SCREEN)).toBe(true);
  });

  it("moves down from the top edge just far enough to be whole", () => {
    const placed = placeByCorner({ right: 2540, bottom: 450 }, WINDOW_EXPANDED, SCREEN);
    expect(placed).toEqual({ x: 2100, y: 0, ...WINDOW_EXPANDED });
    expect(inside(placed, SCREEN)).toBe(true);
  });

  it("respects a work area that does not start at the screen's corner", () => {
    // A second screen to the right, with a panel along its top.
    const area: Box = { x: 2560, y: 44, width: 1920, height: 1036 };
    const placed = placeByCorner({ right: 2860, bottom: 500 }, WINDOW_LOG, area);
    expect(placed).toEqual({ x: 2560, y: 44, ...WINDOW_LOG });
    expect(inside(placed, area)).toBe(true);
  });

  it("pulls a window that hangs off the right or bottom back in as well", () => {
    const placed = placeByCorner({ right: 2700, bottom: 1500 }, WINDOW_COMPACT, SCREEN);
    expect(inside(placed, SCREEN)).toBe(true);
  });

  it("is on screen for every layout wherever the corner is", () => {
    for (const size of [WINDOW_COMPACT, WINDOW_EXPANDED, WINDOW_LOG]) {
      for (const right of [0, 280, 300, 1200, 2560, 2900]) {
        for (const bottom of [0, 430, 600, 1396, 1700]) {
          expect(inside(placeByCorner({ right, bottom }, size, SCREEN), SCREEN)).toBe(true);
        }
      }
    }
  });

  it("keeps the left and top edges in view on a screen smaller than the window", () => {
    const small: Box = { x: 0, y: 0, width: 600, height: 500 };
    expect(placeByCorner({ right: 590, bottom: 490 }, WINDOW_LOG, small)).toMatchObject({
      x: 0,
      y: 0,
    });
  });
});

describe("growing and shrinking her window about its corner", () => {
  const compactAtLeft: Box = { x: 20, y: 950, ...WINDOW_COMPACT };

  it("goes back to where the user put her after being moved in to fit", () => {
    const grown = resizeAboutCorner(compactAtLeft, WINDOW_LOG, SCREEN, null);
    expect(grown.bounds).toEqual({ x: 0, y: 560, ...WINDOW_LOG });
    expect(grown.held).not.toBeNull();
    const shrunk = resizeAboutCorner(grown.bounds, WINDOW_COMPACT, SCREEN, grown.held);
    expect(shrunk.bounds).toEqual(compactAtLeft);
    expect(shrunk.held).toBeNull();
  });

  it("holds the corner through several sizes in a row", () => {
    const log = resizeAboutCorner(compactAtLeft, WINDOW_LOG, SCREEN, null);
    const balloon = resizeAboutCorner(log.bounds, WINDOW_EXPANDED, SCREEN, log.held);
    expect(balloon.bounds).toEqual({ x: 0, y: 560, ...WINDOW_EXPANDED });
    const compact = resizeAboutCorner(balloon.bounds, WINDOW_COMPACT, SCREEN, balloon.held);
    expect(compact.bounds).toEqual(compactAtLeft);
  });

  it("forgets the held corner once the user has moved the window", () => {
    const grown = resizeAboutCorner(compactAtLeft, WINDOW_LOG, SCREEN, null);
    const dragged: Box = { ...grown.bounds, x: 900, y: 300 };
    const shrunk = resizeAboutCorner(dragged, WINDOW_COMPACT, SCREEN, grown.held);
    expect(shrunk.bounds).toEqual({ x: 900 + 760 - 280, y: 300 + 820 - 430, ...WINDOW_COMPACT });
    expect(shrunk.held).toBeNull();
  });

  it("holds nothing when the window fitted where it was", () => {
    const corner: Box = { x: 2260, y: 950, ...WINDOW_COMPACT };
    const grown = resizeAboutCorner(corner, WINDOW_LOG, SCREEN, null);
    expect(grown.held).toBeNull();
    expect(grown.bounds.x + grown.bounds.width).toBe(2540);
    expect(grown.bounds.y + grown.bounds.height).toBe(1380);
  });
});

describe("growing and shrinking her window about its top-right corner (RB45)", () => {
  const atTheTop: Box = { x: 840, y: 104, ...WINDOW_COMPACT };

  it("keeps the top-right corner where there is room, both ways", () => {
    const grown = resizeAboutTopRight(atTheTop, WINDOW_EXPANDED, SCREEN);
    expect(grown).toEqual({ x: 680, y: 104, ...WINDOW_EXPANDED });
    expect(resizeAboutTopRight(grown, WINDOW_COMPACT, SCREEN)).toEqual(atTheTop);
  });

  it("moves in from an edge just far enough to be whole", () => {
    // Its bottom would be at 1,720 px: up to the work area's bottom edge.
    expect(resizeAboutTopRight({ ...atTheTop, y: 900 }, WINDOW_EXPANDED, SCREEN)).toEqual({
      x: 680,
      y: 576,
      ...WINDOW_EXPANDED,
    });
    expect(resizeAboutTopRight({ ...atTheTop, x: 20 }, WINDOW_EXPANDED, SCREEN)).toEqual({
      x: 0,
      y: 104,
      ...WINDOW_EXPANDED,
    });
    const panelAbove: Box = { x: 0, y: 40, width: 2560, height: 1356 };
    expect(resizeAboutTopRight({ ...atTheTop, y: 10 }, WINDOW_EXPANDED, panelAbove)).toEqual({
      x: 680,
      y: 40,
      ...WINDOW_EXPANDED,
    });
  });

  it("keeps the left and top edges in view on a screen smaller than the window", () => {
    const small: Box = { x: 0, y: 0, width: 400, height: 600 };
    expect(resizeAboutTopRight({ ...atTheTop, x: 100, y: 100 }, WINDOW_EXPANDED, small)).toEqual({
      x: 0,
      y: 0,
      ...WINDOW_EXPANDED,
    });
  });
});

/** The KWin helper, run against a stand-in for KWin with one window: hers. */
function kwinWith(start: Box, area: Box = SCREEN) {
  type Handler = () => void;
  const signal = (): { connect(handler: Handler): void; fire(): void } => {
    const handlers: Handler[] = [];
    return {
      connect: (handler) => void handlers.push(handler),
      fire: () => handlers.forEach((run) => run()),
    };
  };
  let geometry = { ...start };
  const companion = {
    internalId: "w1",
    resourceClass: "ai-chan-desktop",
    caption: "AI-chan",
    normalWindow: true,
    interactiveMoveResizeStarted: signal(),
    interactiveMoveResizeFinished: signal(),
    frameGeometryChanged: signal(),
    captionChanged: signal(),
    get frameGeometry(): Box {
      return geometry;
    },
    set frameGeometry(next: Box) {
      geometry = { ...next };
      companion.frameGeometryChanged.fire();
    },
  };
  const workspace = {
    clientArea: () => area,
    windowList: () => [companion],
    windowAdded: signal(),
    virtualScreenGeometryChanged: signal(),
  };
  runInNewContext(helperScript("ai-chan-desktop", "AI-chan", { right: 20, bottom: 16 }), {
    workspace,
    KWin: { PlacementArea: 0 },
  });
  return {
    get geometry(): Box {
      return geometry;
    },
    /** The app asks for a new size; the compositor resizes about the top-left corner. */
    resize(size: { width: number; height: number }): void {
      companion.frameGeometry = { ...geometry, ...size };
    },
    /** The user drags the window to a new place. */
    drag(to: { x: number; y: number }): void {
      companion.interactiveMoveResizeStarted.fire();
      companion.frameGeometry = { ...geometry, ...to };
      companion.interactiveMoveResizeFinished.fire();
    },
  };
}

describe("the KWin helper's placing of her window", () => {
  it("puts her in the bottom-right corner and grows up and to the left from there", () => {
    const kwin = kwinWith({ x: 100, y: 100, ...WINDOW_COMPACT });
    expect(kwin.geometry).toEqual({ x: 2260, y: 950, ...WINDOW_COMPACT });
    kwin.resize(WINDOW_LOG);
    expect(kwin.geometry).toEqual({ x: 1780, y: 560, ...WINDOW_LOG });
  });

  it("keeps the whole window on screen when she stands at the left edge and the log opens", () => {
    const kwin = kwinWith({ x: 100, y: 100, ...WINDOW_COMPACT });
    kwin.drag({ x: 10, y: 950 });
    kwin.resize(WINDOW_LOG);
    expect(kwin.geometry).toEqual({ x: 0, y: 560, ...WINDOW_LOG });
    expect(inside(kwin.geometry, SCREEN)).toBe(true);
    // Closing it takes her back to where she was dragged, not to where the panel pushed her.
    kwin.resize(WINDOW_COMPACT);
    expect(kwin.geometry).toEqual({ x: 10, y: 950, ...WINDOW_COMPACT });
  });

  it("keeps the whole window on screen when she stands at the top and the balloon opens", () => {
    const area: Box = { x: 0, y: 44, width: 2560, height: 1352 };
    const kwin = kwinWith({ x: 100, y: 100, ...WINDOW_COMPACT }, area);
    kwin.drag({ x: 1200, y: 60 });
    kwin.resize(WINDOW_EXPANDED);
    expect(kwin.geometry.y).toBe(44);
    expect(inside(kwin.geometry, area)).toBe(true);
    kwin.resize(WINDOW_COMPACT);
    expect(kwin.geometry).toEqual({ x: 1200, y: 60, ...WINDOW_COMPACT });
  });

  it("matches unpackaged Electron windows by ownPid in consider() when resourceClass differs from appId", () => {
    const connect = () => ({ connect: () => undefined });
    let geometry: Box = { x: 100, y: 100, ...WINDOW_COMPACT };
    const companion = {
      internalId: "dev-electron-1",
      resourceClass: "electron",
      pid: 424242,
      caption: "Astra Navi Desktop",
      normalWindow: true,
      keepAbove: false,
      skipTaskbar: false,
      skipPager: false,
      skipSwitcher: false,
      onAllDesktops: false,
      get frameGeometry() {
        return geometry;
      },
      set frameGeometry(next: Box) {
        geometry = next;
      },
      frameGeometryChanged: connect(),
      interactiveMoveResizeStarted: connect(),
      interactiveMoveResizeFinished: connect(),
      captionChanged: connect(),
    };
    const otherElectron = {
      ...companion,
      internalId: "other-electron-2",
      pid: 999999,
      caption: "Visual Studio Code",
      keepAbove: false,
      frameGeometry: { x: 20, y: 20, width: 1000, height: 700 },
    };
    runInNewContext(
      helperScript(
        "astra-navi-desktop",
        "Astra Navi Desktop",
        { right: 20, bottom: 16 },
        null,
        424242,
      ),
      {
        KWin: { PlacementArea: 0 },
        workspace: {
          windowList: () => [otherElectron, companion],
          windowAdded: connect(),
          virtualScreenGeometryChanged: connect(),
          clientArea: () => SCREEN,
        },
      },
    );
    expect(companion.keepAbove).toBe(true);
    expect(geometry).toEqual({ x: 2260, y: 950, ...WINDOW_COMPACT });
    expect(otherElectron.keepAbove).toBe(false);
  });
});

describe("a task that must not be started twice over", () => {
  it("does nothing for a second request while the first is still going", async () => {
    let started = 0;
    let finish: () => void = () => undefined;
    const run = oneAtATime(
      () =>
        new Promise<void>((resolve) => {
          started += 1;
          finish = resolve;
        }),
      () => undefined,
    );
    const first = run();
    await run();
    await run();
    expect(started).toBe(1);
    finish();
    await first;
    void run();
    expect(started).toBe(2);
    finish();
  });

  it("can be started again after it failed, and hands the failure over without throwing", async () => {
    const errors: unknown[] = [];
    let fail = true;
    let done = 0;
    const run = oneAtATime(
      () => {
        if (fail) return Promise.reject(new Error("the file could not be read"));
        done += 1;
        return Promise.resolve();
      },
      (error) => errors.push(error),
    );
    await expect(run()).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
    fail = false;
    await run();
    expect(done).toBe(1);
  });
});

describe("her window's page, for someone using a screen reader", () => {
  const page = readFile(join(import.meta.dirname, "../src/renderer/index.html"), "utf8");
  const tag = async (id: string): Promise<string> =>
    new RegExp(`<[a-z]+\\b[^>]*\\bid="${id}"[^>]*>`).exec(await page)?.[0] ?? "";

  // The reply is rewritten many times a second while she writes it.
  it("does not read her reply out as each word lands, and has a place to say it once", async () => {
    expect(await tag("reply")).toContain('aria-live="off"');
    expect(await tag("reply-aloud")).toContain('aria-live="polite"');
  });

  it("announces a question at once, from a place that does not take the focus", async () => {
    expect(await tag("permission-ask")).toContain('role="alert"');
    expect(await tag("permission")).toContain('aria-labelledby="permission-title"');
  });

  it("gives no approval button the focus by default", async () => {
    for (const id of ["permission-deny", "permission-session", "permission-allow"]) {
      const button = await tag(id);
      expect(button).toContain('type="button"');
      expect(button).not.toContain("autofocus");
    }
  });

  it("lets the whole command be scrolled from the keyboard, and offers the rest while there is more", async () => {
    expect(await tag("permission-detail")).toContain('tabindex="0"');
    expect(await tag("permission-detail")).toContain('aria-describedby="permission-detail-more"');
    expect(await tag("permission-detail-more")).toMatch(/^<button\b/);
    // Until its end was on show the page says so itself; the script opens the lock.
    expect(await tag("permission")).toContain('data-read="no"');
  });
});

describe("what her window's page may ask of the app", () => {
  const preload = readFile(join(import.meta.dirname, "../src/preload/index.ts"), "utf8");
  const main = readFile(join(import.meta.dirname, "../src/main/index.ts"), "utf8");
  const desktopIpc = readFile(join(import.meta.dirname, "../src/main/desktopIpc.ts"), "utf8");
  // The jumps under her cards (8B-3b) are answered beside the IDE bridge's other channels.
  const ideBridgeIpc = readFile(join(import.meta.dirname, "../src/main/ideBridgeIpc.ts"), "utf8");
  // A practice's buttons on her coach card (phase 9 E1) have their own module.
  const practiceCardIpc = readFile(
    join(import.meta.dirname, "../src/main/practiceCardIpc.ts"),
    "utf8",
  );
  // His marks' panel ("these two", 8A) asks to forget and re-anchor beside them.
  const theseTwo = readFile(join(import.meta.dirname, "../src/main/theseTwoDesktop.ts"), "utf8");
  // The story offers and story lines on her cards (C1) are answered in a file of their own.
  const storiesIpc = readFile(join(import.meta.dirname, "../src/main/storiesIpc.ts"), "utf8");
  const tray = readFile(join(import.meta.dirname, "../src/main/tray.ts"), "utf8");

  /** The handler the app registers for a channel, as written: up to where the next one starts. */
  async function handler(channel: string): Promise<string> {
    for (const file of [desktopIpc, ideBridgeIpc, practiceCardIpc, theseTwo, storiesIpc]) {
      const source = await file;
      const start = source.search(new RegExp(`ipcMain\\.(?:on|handle)\\(\\s*"${channel}"`));
      if (start === -1) continue;
      const next = source.indexOf("ipcMain.", start + 8);
      return source.slice(start, next === -1 ? undefined : next);
    }
    return "";
  }

  // Only her own window is given this bridge. Each handler checks that for itself, so a
  // page added later (or one opened by mistake) cannot send her messages, answer her
  // questions for the user, or open links.
  it("is taken only from her own window, channel by channel", async () => {
    const channels = [
      ...(await preload).matchAll(/ipcRenderer\.(?:send|invoke)\("([a-z:-]+)"/g),
    ].map((match) => match[1] ?? "");
    expect(channels).toContain("permission:answer");
    expect(channels).toContain("chat:send");
    expect(channels.length).toBeGreaterThanOrEqual(12);
    for (const channel of channels) {
      const body = await handler(channel);
      expect(body, `no handler found for ${channel}`).not.toBe("");
      expect(body, `${channel} does not check who is asking`).toContain("fromMainWindow(event)");
    }
  });

  it('resizes her window about the corner the page names: "top" exactly, else "bottom" (RB45)', async () => {
    vi.doMock("electron", async () =>
      (await import("./helpers/electronStandIn.ts")).electronStandIn(),
    );
    try {
      const { resetElectronBus } = await import("./helpers/electronStandIn.ts");
      const bus = resetElectronBus();
      const { registerDesktopIpc } = await import("../src/main/desktopIpc.ts");
      const own = { id: 1 };
      const resized: unknown[][] = [];
      registerDesktopIpc({
        config: { value: { avatarFraming: {} } } as never,
        fromMainWindow: (event) => (event.sender as unknown) === own,
        appState: () => ({}) as never,
        sendPresence: () => undefined,
        resetTyped: () => undefined,
        noteTyped: () => undefined,
        brain: () => null,
        archive: () => null,
        voice: { stopSpeaking: () => undefined } as never,
        interruptBrain: () => undefined,
        resizeWindow: (...args: unknown[]) => {
          resized.push(args);
        },
        openSettings: () => undefined,
        importModel: async () => undefined,
      });
      const handlers = bus.onHandlers.get("window:layout") ?? [];
      expect(handlers).toHaveLength(1);
      const send = (sender: object, ...args: unknown[]): void => {
        handlers[0]?.({ sender } as unknown as Parameters<IpcMainHandler>[0], ...args);
      };
      send({ id: 2 }, "balloon", "top");
      send(own, "balloon", "top");
      send(own, "compact", "bottom");
      send(own, "compact");
      send(own, "log", "TOP");
      send(own, "log", { anchor: "top" });
      send(own, "huge", "top");
      send(own, "balloon", "bottom", "top");
      send(own, "balloon", "bottom", "sideways");
      expect(resized).toEqual([
        ["balloon", "top", "bottom"],
        ["compact", "bottom", "bottom"],
        ["compact", "bottom", "bottom"],
        ["log", "bottom", "bottom"],
        ["log", "bottom", "bottom"],
        ["balloon", "bottom", "top"],
        ["balloon", "bottom", "bottom"],
      ]);
    } finally {
      vi.doUnmock("electron");
    }
  });

  it("keeps only the start of an error the page reports", async () => {
    const body = await handler("model:error");
    expect(body).toMatch(/message\.slice\(0, \d+\)/);
    expect(body).not.toMatch(/console\.error\([^)]*,\s*message\s*\)/);
  });

  // Each of these stops her reply, and with it drops what was waiting behind it; her
  // window is told every time, or it goes on waiting for answers that will never come.
  it("tells her window whenever her reply is stopped", async () => {
    const [source, traySource] = await Promise.all([main, tray]);
    const bare = [...source.matchAll(/brain\??\.interrupt\(\)/g)];
    // The one place that calls it directly is the helper that also tells the window.
    expect(bare).toHaveLength(1);
    expect(source).toMatch(
      /function interruptBrain\(\): void \{\s*brain\?\.interrupt\(\);\s*toldStopped\(\);/,
    );
    const refreshAt = source.indexOf("brain?.refreshInstructions()");
    expect(refreshAt, "refreshInstructions()").toBeGreaterThan(-1);
    expect(source.slice(refreshAt, refreshAt + 220), "refreshInstructions()").toContain(
      "toldStopped()",
    );
    const newConvAt = traySource.indexOf("brain.newConversation()");
    expect(newConvAt, "newConversation()").toBeGreaterThan(-1);
    expect(traySource.slice(newConvAt, newConvAt + 220), "newConversation()").toContain(
      "deps.toldStopped()",
    );
    expect(traySource, "attached newConversation").toContain("deps.newConversation?.()");
  });

  // A late message from a page that is gone must not pass for her window's: the one gate is
  // the stage's contents, null once the stage or its page is destroyed.
  it("trusts only the stage's live contents, and never reaches the page through the window", async () => {
    const source = await main;
    expect(source).toMatch(
      /function stageContents\(\): Electron\.WebContents \| null \{[^}]*contents\.isDestroyed\(\)/,
    );
    expect(source).toMatch(
      /function fromMainWindow\([^)]*\): boolean \{\s*const contents = stageContents\(\);\s*return contents !== null && event\.sender === contents;/,
    );
    const restrictAt = source.indexOf("function restrictPermissions(): void {");
    expect(restrictAt).toBeGreaterThan(-1);
    const restrictBody = source.slice(restrictAt, source.indexOf("\n}\n", restrictAt));
    expect(restrictBody).toContain("contents !== null && contents === stageContents();");
    expect(source).toContain("event.sender === stageContents()");
    expect(source).not.toMatch(/\bmainWindow\??\.webContents/);
    expect(source).not.toMatch(/\bwindow\??\.webContents/);
  });
});
