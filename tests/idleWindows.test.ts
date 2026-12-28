import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveSubtitlesOverlayPayload } from "../src/shared/liveSubtitles.ts";

const { FakeWindow, windows } = vi.hoisted(() => {
  const windows: FakeWindow[] = [];
  class FakeWindow {
    readonly handlers = new Map<string, Set<(...args: unknown[]) => void>>();
    destroyed = false;
    visible = false;
    /** The page she reads; a test may hold it back. */
    page: () => Promise<unknown> = () =>
      Promise.resolve({ title: "A page", text: "Some text", url: "https://example.org/" });
    readonly webContents: Record<string, unknown>;

    constructor() {
      windows.push(this);
      const own = new Map<string, Set<(...args: unknown[]) => void>>();
      const add = (name: string, handler: (...args: unknown[]) => void): void => {
        own.set(name, (own.get(name) ?? new Set()).add(handler));
      };
      this.webContents = {
        setWebRTCIPHandlingPolicy: () => undefined,
        setWindowOpenHandler: () => undefined,
        isDestroyed: () => this.destroyed,
        on: add,
        once: add,
        off: (name: string, handler: (...args: unknown[]) => void) => own.get(name)?.delete(handler),
        stop: () => undefined,
        send: () => undefined,
        loadURL: () => {
          queueMicrotask(() => {
            for (const handler of [...(own.get("did-finish-load") ?? [])]) handler();
          });
          return Promise.resolve();
        },
        executeJavaScript: () => this.page(),
      };
    }
    on(name: string, handler: (...args: unknown[]) => void): void {
      this.handlers.set(name, (this.handlers.get(name) ?? new Set()).add(handler));
    }
    once(name: string, handler: (...args: unknown[]) => void): void {
      this.on(name, handler);
    }
    loadURL(): Promise<void> {
      return Promise.resolve();
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
    destroy(): void {
      this.destroyed = true;
      for (const handler of this.handlers.get("closed") ?? []) handler();
    }
    show(): void {
      this.visible = true;
    }
    showInactive(): void {
      this.visible = true;
    }
    hide(): void {
      this.visible = false;
    }
    isVisible(): boolean {
      return this.visible;
    }
    getBounds(): object {
      return { x: 0, y: 0, width: 800, height: 120 };
    }
    setBounds(): void {}
    setIgnoreMouseEvents(): void {}
    setAlwaysOnTop(): void {}
    setVisibleOnAllWorkspaces(): void {}
  }
  return { FakeWindow, windows };
});

vi.mock("electron", () => ({
  app: { isPackaged: true, getName: () => "Astra Navi" },
  BrowserWindow: FakeWindow,
  ipcMain: { handle: () => undefined },
  screen: {
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
  },
  session: {
    fromPartition: vi.fn(() =>
      Object.assign(new EventEmitter(), {
        setPermissionRequestHandler: () => undefined,
        setPermissionCheckHandler: () => undefined,
        webRequest: { onBeforeRequest: () => undefined },
      }),
    ),
  },
  shell: {},
}));

import { session } from "electron";
import { BrowserDeck } from "../src/main/browser.ts";
import { SubtitlesOverlayWindow } from "../src/main/subtitlesOverlay.ts";

const open = (): number => windows.filter((window) => !window.destroyed).length;

beforeEach(() => {
  windows.length = 0;
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("her browser", () => {
  const deck = (): BrowserDeck =>
    new BrowserDeck({
      onNeedsHuman: () => undefined,
      isQuitting: () => false,
      idleTeardownMs: 60_000,
    });

  it("closes after a quiet time, and opens again for the next page in the same session", async () => {
    vi.mocked(session.fromPartition).mockClear();
    const browser = deck();
    const first = browser.read("https://example.org/");
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await first).text).toContain("Some text");
    await vi.advanceTimersByTimeAsync(50_000);
    expect(open()).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(open()).toBe(0);

    const second = browser.read("https://example.org/");
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await second).text).toContain("Some text");
    expect(windows).toHaveLength(2);
    expect(session.fromPartition).toHaveBeenCalledTimes(1);
  });

  it("stays open while a page is in use or was only just left", async () => {
    const browser = deck();
    const first = browser.read("https://example.org/");
    await vi.advanceTimersByTimeAsync(1_000);
    await first;
    await vi.advanceTimersByTimeAsync(59_000);
    // Asked for with a second to go; this page answers only after the old time is up.
    const window = windows[0];
    if (!window) throw new Error("no window");
    window.page = () =>
      new Promise((resolve) =>
        setTimeout(() => resolve({ title: "Slow", text: "Late text", url: "x" }), 5_000),
      );
    const second = browser.read("https://example.org/");
    await vi.advanceTimersByTimeAsync(7_000);
    expect((await second).text).toContain("Late text");
    await vi.advanceTimersByTimeAsync(50_000);
    expect(open()).toBe(1);
    expect(windows).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(open()).toBe(0);
  });

  it("leaves no timer behind when she is closed", async () => {
    const browser = deck();
    const read = browser.read("https://example.org/");
    await vi.advanceTimersByTimeAsync(1_000);
    await read;
    expect(vi.getTimerCount()).toBe(1);
    browser.dispose();
    expect(open()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the subtitles window", () => {
  const payload: LiveSubtitlesOverlayPayload = {
    visible: true,
    mode: "ja-en",
    dualLine: true,
    state: "listening",
    micMuted: false,
    captions: [],
    updatedAtMs: 1,
  };
  const overlay = (): SubtitlesOverlayWindow =>
    new SubtitlesOverlayWindow({
      appOrigin: "astranavi://app",
      linuxDesktopEnv: null,
      idleTeardownMs: 60_000,
    });

  it("closes once subtitles have been off for a while, and comes back with them", async () => {
    const subtitles = overlay();
    await subtitles.ensureVisible(payload);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(open()).toBe(1);
    await subtitles.hideAndClear();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(open()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(open()).toBe(0);
    expect(subtitles.visible).toBe(false);

    await subtitles.ensureVisible(payload);
    expect(open()).toBe(1);
    expect(subtitles.visible).toBe(true);
  });

  it("stays when subtitles come back before that", async () => {
    const subtitles = overlay();
    await subtitles.ensureVisible(payload);
    await subtitles.hideAndClear();
    await vi.advanceTimersByTimeAsync(30_000);
    await subtitles.ensureVisible(payload);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(windows).toHaveLength(1);
    expect(open()).toBe(1);
    await subtitles.hideAndClear();
    await subtitles.dispose();
    expect(open()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
