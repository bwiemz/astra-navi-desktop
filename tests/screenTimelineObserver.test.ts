import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import {
  ScreenTimelineConnector,
  type ActiveWindowInfo,
} from "../src/core/memoryConnectors/index.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

describe("the screen timeline really observes the focused window, in RAM only", () => {
  it("the daemon records the focused window once enabled, skips repeats, exclusions and private windows, and stops looking when disabled", async () => {
    const dataDir = await makeTempDir("astra-st-observe-");
    let focused: ActiveWindowInfo | null = { app: "org.kde.kate", title: "notes.md" };
    let asked = 0;
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      activeWindowProbe: async () => {
        asked += 1;
        return focused;
      },
    });
    await daemon.start();
    const rpc = async (name: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      const handler = daemon.getRegisteredRpcHandler(name);
      if (!handler) throw new Error(`${name} is not registered`);
      return handler(params, { emitEvent: () => undefined });
    };
    try {
      const timeline = daemon.getScreenTimeline();
      if (!timeline) throw new Error("expected the screen timeline");
      // Off by default: nothing is looked at.
      expect(await timeline.observeOnce()).toBe("not-started");
      expect(asked).toBe(0);

      await rpc("connectors.enable", { kind: "screen_timeline", scopePromptConfirmed: true });
      expect(await timeline.observeOnce()).toBe("recorded");
      expect(await timeline.observeOnce()).toBe("unchanged");

      focused = { app: "firefox", title: "Mozilla Firefox Private Browsing" };
      expect(await timeline.observeOnce()).toBe("skipped");

      daemon
        .getMemoryStore()
        ?.getExclusionPolicy()
        ?.addRule({ apps: ["SecretNotes"] });
      focused = { app: "SecretNotes", title: "plans" };
      expect(await timeline.observeOnce()).toBe("skipped");

      focused = { app: "org.kde.dolphin", title: "Downloads" };
      expect(await timeline.observeOnce()).toBe("recorded");

      const listed = (await rpc("connectors.screenTimeline.entries")) as {
        entries: { app: string; title: string }[];
      };
      expect(listed.entries.map((e) => `${e.app}: ${e.title}`)).toEqual([
        "org.kde.kate: notes.md",
        "org.kde.dolphin: Downloads",
      ]);

      await rpc("connectors.disable", { kind: "screen_timeline" });
      const before = asked;
      expect(await timeline.observeOnce()).toBe("not-started");
      expect(asked).toBe(before);
      expect(timeline.entries()).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  it("does not look at the desktop while a game runs", async () => {
    let gameRunning = true;
    const readActiveWindow = vi.fn(async () => ({ app: "org.kde.kate", title: "notes.md" }));
    const timeline = new ScreenTimelineConnector({
      dataDir: await makeTempDir("astra-st-game-"),
      exclusionPolicy: new ExclusionPolicy({ home: tmpdir() }),
      enabled: true,
      observer: { readActiveWindow, isGameActive: () => gameRunning, autoPoll: false },
    });
    await timeline.start();
    expect(await timeline.observeOnce()).toBe("game");
    expect(readActiveWindow).not.toHaveBeenCalled();
    gameRunning = false;
    expect(await timeline.observeOnce()).toBe("recorded");
    expect(timeline.entries()).toHaveLength(1);
    await timeline.stop();
  });

  it("a purge is not undone by the window that is still focused", async () => {
    let focused: ActiveWindowInfo = { app: "okular", title: "bank statement.pdf" };
    const timeline = new ScreenTimelineConnector({
      dataDir: await makeTempDir("astra-st-purge-"),
      enabled: true,
      observer: { readActiveWindow: async () => focused, autoPoll: false },
    });
    await timeline.start();
    expect(await timeline.observeOnce()).toBe("recorded");
    expect(timeline.clear()).toBe(1);
    // The same window, still focused on the next look, does not come back.
    expect(await timeline.observeOnce()).toBe("unchanged");
    expect(timeline.entries()).toEqual([]);
    // A window the owner moves to afterwards is recorded as usual.
    focused = { app: "org.kde.kate", title: "notes.md" };
    expect(await timeline.observeOnce()).toBe("recorded");
    expect(timeline.entries().map((e) => e.app)).toEqual(["org.kde.kate"]);
    await timeline.stop();
  });

  it("looks on a timer while started, and the timer ends with stop()", async () => {
    vi.useFakeTimers();
    const readActiveWindow = vi.fn(async () => ({
      app: "org.kde.kate",
      title: `notes ${readActiveWindow.mock.calls.length}`,
    }));
    const timeline = new ScreenTimelineConnector({
      dataDir: await makeTempDir("astra-st-timer-"),
      enabled: true,
      observer: { readActiveWindow, intervalMs: 1000 },
    });
    await timeline.start();
    expect(timeline.isObserving).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(readActiveWindow).toHaveBeenCalledTimes(3);
    expect(timeline.entries()).toHaveLength(3);
    await timeline.stop();
    expect(timeline.isObserving).toBe(false);
    expect(timeline.entries()).toEqual([]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(readActiveWindow).toHaveBeenCalledTimes(3);
  });
});
