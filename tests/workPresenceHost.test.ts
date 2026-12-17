import { describe, expect, it, vi } from "vitest";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import {
  createToolPresence,
  presenceWindowExcluded,
  rectInsideWindow,
  type ToolPresenceDeps,
} from "../src/core/workPresenceHost.ts";
import type { WorkPresencePort, WorkTargetRequest } from "../src/shared/workPresence.ts";

import { layoutOf, pwin } from "./helpers/presenceWindows.ts";

const REQ: WorkTargetRequest = {
  kind: "type",
  windowRect: { x: 0, y: 0, width: 640, height: 480 },
};

describe("createToolPresence", () => {
  it("reads away at call time", async () => {
    const show = vi.fn<WorkPresencePort["show"]>(async () => "ready");
    let away = false;
    const presence = createToolPresence({ port: { show }, away: () => away });
    await presence.target(REQ);
    away = true;
    await presence.target(REQ);
    expect(show.mock.calls.map((c) => c[1].away)).toEqual([false, true]);
    expect(show.mock.calls[0]?.[0]).toBe(REQ);
  });

  it("I3: hands the turn's Stop to the port, and sends nothing once it was pressed", async () => {
    const show = vi.fn<WorkPresencePort["show"]>(async () => "ready");
    const presence = createToolPresence({ port: { show }, away: () => false });
    const stop = new AbortController();
    await presence.target(REQ, { signal: stop.signal });
    expect(show.mock.calls[0]?.[1]).toEqual({ away: false, signal: stop.signal });
    await presence.target(REQ);
    expect(show.mock.calls[1]?.[1]).toEqual({ away: false });
    stop.abort();
    await expect(presence.target(REQ, { signal: stop.signal })).resolves.toBeNull();
    expect(show).toHaveBeenCalledTimes(2);
  });

  it("swallows a rejecting port", async () => {
    const show = vi.fn<WorkPresencePort["show"]>(async () => Promise.reject(new Error("x")));
    const presence = createToolPresence({ port: { show }, away: () => false });
    await expect(presence.target(REQ)).resolves.toBeNull();
  });

  it("swallows a port that throws synchronously", async () => {
    const presence = createToolPresence({
      port: {
        show: () => {
          throw new Error("sync");
        },
      },
      away: () => false,
    });
    await expect(presence.target(REQ)).resolves.toBeNull();
  });

  it("subject resolves and launch just runs without a layout source", async () => {
    const presence = createToolPresence({ port: { show: async () => "ready" }, away: () => false });
    await expect(presence.subject({ kind: "ide" })).resolves.toBeUndefined();
    await expect(presence.launch({}, async () => 7)).resolves.toBe(7);
  });
});

describe("subject and launch", () => {
  const ide = pwin({
    id: "i",
    app: "code",
    title: "secret title",
    x: 5,
    y: 6,
    width: 700,
    height: 500,
  });
  const clients = [{ ide: "vscode", workspaces: ["/p/proj"], lastSeenAt: "2026-12-12T10:00:00Z" }];

  function build(over: Partial<ToolPresenceDeps> = {}) {
    const show = vi.fn<WorkPresencePort["show"]>(async () => "ready");
    const getLayout = vi.fn(async () => layoutOf(ide));
    const presence = createToolPresence({
      port: { show },
      away: () => false,
      getLayout,
      ideClients: () => clients,
      isExcluded: () => false,
      turnSignal: () => new AbortController().signal,
      ...over,
    });
    return { presence, show, getLayout };
  }

  it("sends one datapad with the IDE window's rect and nothing else", async () => {
    const { presence, show } = build();
    await presence.subject({ kind: "path", path: "/p/proj/src/a.ts" });
    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0]?.[0]).toEqual({
      kind: "datapad",
      windowRect: { x: 5, y: 6, width: 700, height: 500 },
    });
    expect(JSON.stringify(show.mock.calls)).not.toContain("secret");
  });

  it("reuses the layout for two seconds", async () => {
    let t = 1000;
    const { presence, getLayout } = build({ now: () => t });
    await presence.subject({ kind: "ide" });
    t += 1900;
    await presence.subject({ kind: "ide" });
    expect(getLayout).toHaveBeenCalledTimes(1);
    t += 200;
    await presence.subject({ kind: "ide" });
    expect(getLayout).toHaveBeenCalledTimes(2);
  });

  it("sends nothing for a path outside every workspace or with no IDE connected", async () => {
    const outside = build();
    await outside.presence.subject({ kind: "path", path: "/elsewhere/a.ts" });
    expect(outside.show).not.toHaveBeenCalled();
    const noIde = build({ ideClients: () => [] });
    await noIde.presence.subject({ kind: "ide" });
    expect(noIde.show).not.toHaveBeenCalled();
  });

  it("I5: asks for no layout when no connected IDE could hold the file", async () => {
    const outside = build();
    await outside.presence.subject({ kind: "path", path: "/elsewhere/a.ts" });
    expect(outside.getLayout).not.toHaveBeenCalled();
    const noIde = build({ ideClients: () => [] });
    await noIde.presence.subject({ kind: "ide" });
    await noIde.presence.subject({ kind: "path", path: "/p/proj/src/a.ts" });
    expect(noIde.getLayout).not.toHaveBeenCalled();
    const noClients = build({ ideClients: undefined });
    await noClients.presence.subject({ kind: "ide" });
    expect(noClients.getLayout).not.toHaveBeenCalled();
    // A file inside a workspace, any IDE, and browsers still look.
    const inside = build();
    await inside.presence.subject({ kind: "path", path: "/p/proj/src/a.ts" });
    await inside.presence.subject({ kind: "browser" });
    expect(inside.getLayout).toHaveBeenCalledTimes(1);
    const anyIde = build();
    await anyIde.presence.subject({ kind: "ide" });
    expect(anyIde.getLayout).toHaveBeenCalledTimes(1);
  });

  it("goes to the one browser window, and to none when there are two or none", async () => {
    const ff = pwin({ id: "f", app: "org.mozilla.firefox", x: 1, y: 2, width: 3, height: 4 });
    const one = build({ getLayout: async () => layoutOf(ide, ff) });
    await one.presence.subject({ kind: "browser" });
    expect(one.show.mock.calls[0]?.[0]).toEqual({
      kind: "datapad",
      windowRect: { x: 1, y: 2, width: 3, height: 4 },
    });
    const two = build({
      getLayout: async () => layoutOf(ff, pwin({ id: "g", app: "Google-Chrome" })),
    });
    await two.presence.subject({ kind: "browser" });
    expect(two.show).not.toHaveBeenCalled();
    const zero = build();
    await zero.presence.subject({ kind: "browser" });
    expect(zero.show).not.toHaveBeenCalled();
  });

  it("swallows a failing layout", async () => {
    const { presence, show } = build({ getLayout: async () => Promise.reject(new Error("x")) });
    await expect(presence.subject({ kind: "ide" })).resolves.toBeUndefined();
    expect(show).not.toHaveBeenCalled();
  });

  it("launch returns run()'s value even when the watcher finds nothing", async () => {
    vi.useFakeTimers();
    try {
      const { presence, show } = build();
      await expect(presence.launch({ appId: "gimp.desktop" }, async () => "ok")).resolves.toBe(
        "ok",
      );
      await vi.advanceTimersByTimeAsync(5000);
      expect(show).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("launch announces a window that appears later, without waiting for the reply", async () => {
    vi.useFakeTimers();
    try {
      let opened = false;
      const fresh = pwin({ id: "new", app: "gimp", x: 9, y: 8, width: 7, height: 6 });
      const show = vi.fn<WorkPresencePort["show"]>(() => new Promise<never>(() => undefined));
      const { presence } = build({
        getLayout: async () => (opened ? layoutOf(ide, fresh) : layoutOf(ide)),
        port: { show },
      });
      const result = await presence.launch({ appId: "gimp.desktop" }, async () => {
        opened = true;
        return 3;
      });
      expect(result).toBe(3);
      await vi.advanceTimersByTimeAsync(500);
      expect(show).toHaveBeenCalledTimes(1);
      expect(show.mock.calls[0]?.[0]).toEqual({
        kind: "window",
        windowRect: { x: 9, y: 8, width: 7, height: 6 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("launch runs and returns when the snapshot fails, with no watcher", async () => {
    const getLayout = vi.fn(async () => Promise.reject(new Error("no layout")));
    const { presence, show } = build({ getLayout });
    await expect(presence.launch({}, async () => "ran")).resolves.toBe("ran");
    expect(getLayout).toHaveBeenCalledTimes(1);
    expect(show).not.toHaveBeenCalled();
  });

  it("launch stops watching when the turn signal aborts", async () => {
    vi.useFakeTimers();
    try {
      const abort = new AbortController();
      const getLayout = vi.fn(async () => layoutOf(ide));
      const { presence } = build({ getLayout, turnSignal: () => abort.signal });
      await presence.launch({}, async () => 1);
      abort.abort();
      await vi.advanceTimersByTimeAsync(100);
      const calls = getLayout.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(getLayout.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never queries the layout when away or when the port says it cannot show", async () => {
    vi.useFakeTimers();
    try {
      const cases: Partial<ToolPresenceDeps>[] = [
        { away: () => true },
        { port: { show: async () => "ready", canShow: () => false } },
      ];
      for (const over of cases) {
        const getLayout = vi.fn(async () => layoutOf(ide));
        const { presence, show } = build({ getLayout, ...over });
        await presence.subject({ kind: "ide" });
        await expect(presence.launch({}, async () => "ran")).resolves.toBe("ran");
        await vi.advanceTimersByTimeAsync(5000);
        expect(getLayout).not.toHaveBeenCalled();
        expect(show).not.toHaveBeenCalled();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("still asks when the port says it can show", async () => {
    const getLayout = vi.fn(async () => layoutOf(ide));
    const show = vi.fn<WorkPresencePort["show"]>(async () => "ready");
    const { presence } = build({ getLayout, port: { show, canShow: () => true } });
    await presence.subject({ kind: "ide" });
    expect(show).toHaveBeenCalledTimes(1);
  });
});

describe("presenceWindowExcluded", () => {
  const OWN = ["Astra Navi", "astra-navi-desktop"];
  const plain = pwin({ id: "k", app: "org.kde.kate", title: "notes.txt — Kate" });

  it("lets an ordinary window through, with or without a policy", () => {
    expect(presenceWindowExcluded(plain, OWN, null)).toBe(false);
    expect(presenceWindowExcluded(plain, OWN, new ExclusionPolicy({ apps: ["gimp"] }))).toBe(false);
  });

  it("excludes her own windows, whatever the case of the app name", () => {
    expect(presenceWindowExcluded(pwin({ id: "me", app: "ASTRA-NAVI-DESKTOP" }), OWN, null)).toBe(
      true,
    );
    expect(presenceWindowExcluded(pwin({ id: "me2", app: "astra navi" }), OWN, null)).toBe(true);
  });

  it("excludes private and banking windows by their titles", () => {
    const privateTab = pwin({ id: "p", app: "firefox", title: "Sign in - Private Browsing" });
    const incognito = pwin({ id: "i", app: "chromium", title: "New Tab - Incognito" });
    const bank = pwin({ id: "b", app: "firefox", title: "Online Banking - My Bank" });
    for (const w of [privateTab, incognito, bank]) {
      expect(presenceWindowExcluded(w, OWN, null), w.title).toBe(true);
    }
  });

  it("excludes what the user's rules exclude", () => {
    const policy = new ExclusionPolicy({ apps: ["org.kde.kate"] });
    expect(presenceWindowExcluded(plain, OWN, policy)).toBe(true);
  });

  it("needs only a window's app and title", () => {
    expect(presenceWindowExcluded({ app: "firefox", title: "Private Browsing" }, OWN, null)).toBe(
      true,
    );
  });
});

describe("rectInsideWindow", () => {
  const WINDOW = { x: 100, y: 100, width: 800, height: 600 };

  it("keeps a box whose centre lies inside the window, as four numbers", () => {
    expect(rectInsideWindow({ x: 140, y: 150, width: 80, height: 30 }, WINDOW)).toEqual({
      x: 140,
      y: 150,
      width: 80,
      height: 30,
    });
  });

  it("drops a box whose centre is outside, and a missing one", () => {
    expect(rectInsideWindow({ x: 10, y: 10, width: 80, height: 30 }, WINDOW)).toBeUndefined();
    expect(rectInsideWindow(undefined, WINDOW)).toBeUndefined();
  });

  it("drops a box with no area, or an unreadable one, so the target is not refused for it", () => {
    for (const rect of [
      { x: 140, y: 150, width: 0, height: 30 },
      { x: 140, y: 150, width: 80, height: 0 },
      { x: 140, y: 150, width: -5, height: 30 },
      { x: 140, y: 150, width: Number.NaN, height: 30 },
    ]) {
      expect(rectInsideWindow(rect, WINDOW), JSON.stringify(rect)).toBeUndefined();
    }
  });
});
