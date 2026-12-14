import { describe, expect, it } from "vitest";
import type { StageCropState } from "../src/shared/stageCrop.ts";
import {
  createStageWindow,
  STAGE_RESIZE_SETTLE_MS,
  type StageWindowClasses,
  type StageWindowOptions,
} from "../src/main/stageWindow.ts";

type Listener = (...args: unknown[]) => void;
type Box = { x: number; y: number; width: number; height: number };

class Emitter {
  readonly listeners = new Map<string, Listener[]>();
  on(event: string, fn: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn]);
    return this;
  }
  once(event: string, fn: Listener): this {
    const wrapper: Listener = (...args) => {
      this.listeners.set(
        event,
        (this.listeners.get(event) ?? []).filter((l) => l !== wrapper),
      );
      fn(...args);
    };
    return this.on(event, wrapper);
  }
  emit(event: string, ...args: unknown[]): void {
    for (const fn of [...(this.listeners.get(event) ?? [])]) fn(...args);
  }
}

class FakeContents extends Emitter {
  destroyed = false;
  closeCalls = 0;
  focusCalls = 0;
  focus(): void {
    this.focusCalls += 1;
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  close(): void {
    this.closeCalls += 1;
  }
}

function harness(
  mode: "crop" | "fill",
  windowOptions?: Electron.BaseWindowConstructorOptions,
  onCropChange?: StageWindowOptions["onCropChange"],
) {
  const log: string[] = [];
  const built: { windows: FakeBase[]; views: FakeView[]; browserWindows: FakeBrowser[] } = {
    windows: [],
    views: [],
    browserWindows: [],
  };
  class FakeBase extends Emitter {
    bounds: Box;
    readonly contentView = {
      children: [] as FakeView[],
      addChildView: (view: FakeView): void => {
        this.contentView.children.push(view);
        log.push("addChildView");
      },
    };
    readonly options: Electron.BaseWindowConstructorOptions;
    constructor(options: Electron.BaseWindowConstructorOptions) {
      super();
      this.options = options;
      this.bounds = {
        x: 0,
        y: 0,
        width: options.width ?? 0,
        height: options.height ?? 0,
      };
      built.windows.push(this);
    }
    getBounds(): Box {
      return { ...this.bounds };
    }
    contentBounds: Box | null = null;
    getContentBounds(): Box {
      return { ...(this.contentBounds ?? this.bounds) };
    }
  }
  class FakeBrowser extends FakeBase {
    readonly webContents = new FakeContents();
    readonly browserOptions: Electron.BrowserWindowConstructorOptions;
    constructor(browserOptions: Electron.BrowserWindowConstructorOptions) {
      super(browserOptions);
      this.browserOptions = browserOptions;
      built.browserWindows.push(this);
    }
  }
  class FakeView {
    readonly webContents = new FakeContents();
    background: string | null = null;
    readonly boundsSet: Box[] = [];
    readonly options: Electron.WebContentsViewConstructorOptions;
    constructor(options: Electron.WebContentsViewConstructorOptions) {
      this.options = options;
      built.views.push(this);
    }
    setBackgroundColor(color: string): void {
      this.background = color;
    }
    setBounds(box: Box): void {
      this.boundsSet.push(box);
      log.push("setBounds");
    }
  }
  const classes = {
    BaseWindow: FakeBase,
    BrowserWindow: FakeBrowser,
    WebContentsView: FakeView,
  } as unknown as StageWindowClasses;
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  const options: StageWindowOptions = {
    mode,
    onCropChange,
    window: windowOptions ?? { width: 280, height: 430, frame: false, transparent: true, show: false },
    webPreferences: { contextIsolation: true },
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, live: true };
        timers.push(entry);
        return entry;
      },
      clear(handle) {
        (handle as { live: boolean }).live = false;
      },
    },
  };
  const stage = createStageWindow(classes, options);
  const fireTimers = (): void => {
    for (const t of timers) {
      if (!t.live) continue;
      t.live = false;
      t.fn();
    }
  };
  const only = <T>(list: T[]): T => {
    const item = list[0];
    if (item === undefined) throw new Error("nothing was built");
    return item;
  };
  return {
    stage,
    options,
    built,
    log,
    timers,
    fireTimers,
    win: () => only(built.windows),
    view: () => only(built.views),
    browser: () => only(built.browserWindows),
  };
}

describe("createStageWindow in crop mode", () => {
  it("builds a window and a page view, not a BrowserWindow", () => {
    const h = harness("crop");
    const { stage, options } = h;
    expect(h.built.browserWindows).toHaveLength(0);
    expect(h.built.windows).toHaveLength(1);
    const window = h.win();
    expect(window.options).toBe(options.window);
    expect("webPreferences" in window.options).toBe(false);
    expect(h.built.views).toHaveLength(1);
    const view = h.view();
    expect(view.options).toEqual({ webPreferences: options.webPreferences });
    expect(view.background).toBe("#00000000");
    expect(window.contentView.children).toEqual([view]);
    expect(view.boundsSet[0]).toEqual({ x: -480, y: -390, width: 760, height: 1210 });
    expect(stage.contents).toBe(view.webContents);
    expect(stage.window).toBe(window);
    expect(stage.mode).toBe("crop");
  });

  it("showCrop moves the view at once and remembers the size and side", () => {
    const h = harness("crop");
    const { stage, timers } = h;
    const view = h.view();
    stage.showCrop({ width: 440, height: 820 }, "bottom");
    expect(view.boundsSet.at(-1)).toEqual({ x: -320, y: 0, width: 760, height: 1210 });
    stage.showCrop({ width: 440, height: 820 }, "top");
    expect(view.boundsSet.at(-1)).toEqual({ x: -320, y: -390, width: 760, height: 1210 });
    expect(stage.cropState()).toEqual({ mode: "crop", width: 440, height: 820, drawn: "top" });
    expect(timers.filter((t) => t.live)).toHaveLength(0);
  });

  it("remembers the size the view shows, clamped, not the one it was given", () => {
    const { stage } = harness("crop");
    stage.showCrop({ width: 1000, height: 1000 }, "bottom");
    expect(stage.cropState()).toEqual({ mode: "crop", width: 760, height: 820, drawn: "bottom" });
    stage.showCrop({ width: 10, height: Number.NaN }, "top");
    expect(stage.cropState()).toEqual({ mode: "crop", width: 280, height: 430, drawn: "top" });
  });

  it("reports a first crop the view really shows when the window has no size", () => {
    const h = harness("crop", {});
    expect(h.stage.cropState().width).toBe(280);
  });

  it("follows a size the OS changed, once it has settled", () => {
    const h = harness("crop");
    const { stage, timers, fireTimers } = h;
    const window = h.win();
    const view = h.view();
    stage.showCrop({ width: 280, height: 430 }, "top");
    const before = view.boundsSet.length;
    window.bounds = { x: 0, y: 0, width: 760, height: 820 };
    window.emit("resize");
    expect(view.boundsSet).toHaveLength(before);
    expect(timers.at(-1)?.ms).toBe(STAGE_RESIZE_SETTLE_MS);
    fireTimers();
    expect(view.boundsSet.at(-1)).toEqual({ x: 0, y: -390, width: 760, height: 1210 });
    expect(stage.cropState()).toEqual({ mode: "crop", width: 760, height: 820, drawn: "top" });
  });

  it("tells onCropChange once when an OS resize settles, never from showCrop or a cancelled resize", () => {
    const seen: StageCropState[] = [];
    const h = harness("crop", undefined, (state) => seen.push(state));
    const window = h.win();
    h.stage.showCrop({ width: 440, height: 820 }, "top");
    expect(seen).toHaveLength(0);
    window.bounds = { x: 0, y: 0, width: 760, height: 820 };
    window.emit("resize");
    h.stage.showCrop({ width: 300, height: 500 }, "top");
    h.fireTimers();
    expect(seen).toHaveLength(0);
    window.bounds = { x: 0, y: 0, width: 760, height: 820 };
    window.emit("resize");
    h.fireTimers();
    expect(seen).toEqual([{ mode: "crop", width: 760, height: 820, drawn: "top" }]);
  });

  it("a stale resize does not undo a newer crop", () => {
    const h = harness("crop");
    const { stage, fireTimers } = h;
    const window = h.win();
    const view = h.view();
    stage.showCrop({ width: 440, height: 820 }, "bottom");
    window.emit("resize");
    stage.showCrop({ width: 760, height: 820 }, "bottom");
    const after = view.boundsSet.length;
    fireTimers();
    expect(view.boundsSet).toHaveLength(after);
    expect(view.boundsSet.at(-1)).toEqual({ x: 0, y: 0, width: 760, height: 1210 });
    expect(stage.cropState().width).toBe(760);
  });

  it("closes the page when the window closes, once, unless it is already gone", () => {
    const first = harness("crop");
    first.win().emit("closed");
    expect(first.view().webContents.closeCalls).toBe(1);
    const second = harness("crop");
    second.view().webContents.destroyed = true;
    second.win().emit("closed");
    expect(second.view().webContents.closeCalls).toBe(0);
  });

  it("pushes a window focus into the page, once, unless the page is gone", () => {
    const h = harness("crop");
    h.win().emit("focus");
    expect(h.view().webContents.focusCalls).toBe(1);
    h.view().webContents.destroyed = true;
    h.win().emit("focus");
    expect(h.view().webContents.focusCalls).toBe(1);
  });

  it("onceReadyToShow fires on the first did-finish-load only", () => {
    const h = harness("crop");
    const { stage } = h;
    let calls = 0;
    stage.onceReadyToShow(() => (calls += 1));
    h.win().emit("ready-to-show");
    expect(calls).toBe(0);
    h.view().webContents.emit("did-finish-load");
    h.view().webContents.emit("did-finish-load");
    expect(calls).toBe(1);
  });
});

describe("createStageWindow in fill mode", () => {
  it("registers no focus forwarding (BrowserWindow does it itself)", () => {
    const h = harness("fill");
    h.browser().emit("focus");
    expect(h.browser().webContents.focusCalls).toBe(0);
  });

  it("is today's BrowserWindow, with no view", () => {
    const h = harness("fill");
    const { stage, options } = h;
    expect(h.built.windows).toHaveLength(1);
    expect(h.built.browserWindows).toHaveLength(1);
    expect(h.built.views).toHaveLength(0);
    const window = h.browser();
    expect(window.browserOptions).toEqual({
      ...options.window,
      webPreferences: options.webPreferences,
    });
    expect(stage.contents).toBe(window.webContents);
    expect(stage.window).toBe(window);
    expect(stage.mode).toBe("fill");
  });

  it("showCrop sets no bounds and cropState reports the window's own size", () => {
    const h = harness("fill");
    const { stage, log } = h;
    stage.showCrop({ width: 440, height: 820 }, "top");
    expect(log).not.toContain("setBounds");
    h.browser().bounds = { x: 5, y: 6, width: 300, height: 500 };
    h.browser().contentBounds = { x: 6, y: 30, width: 298, height: 470 };
    expect(stage.cropState()).toEqual({ mode: "fill", width: 298, height: 470, drawn: "top" });
  });

  it("onceReadyToShow fires on the window's ready-to-show", () => {
    const h = harness("fill");
    const { stage } = h;
    let calls = 0;
    stage.onceReadyToShow(() => (calls += 1));
    h.browser().webContents.emit("did-finish-load");
    expect(calls).toBe(0);
    h.browser().emit("ready-to-show");
    h.browser().emit("ready-to-show");
    expect(calls).toBe(1);
  });
});
