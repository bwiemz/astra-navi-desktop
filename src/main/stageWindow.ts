import type {
  BaseWindow,
  BaseWindowConstructorOptions,
  BrowserWindow,
  BrowserWindowConstructorOptions,
  WebContents,
  WebContentsView,
  WebContentsViewConstructorOptions,
  WebPreferences,
} from "electron";
import {
  cropFor,
  viewBoundsFor,
  type StageCropState,
  type StageDrawnSide,
  type StageMode,
} from "../shared/stageCrop.ts";

/** The Electron classes the stage is built from; injected so tests can fake them. */
export interface StageWindowClasses {
  BaseWindow: new (options: BaseWindowConstructorOptions) => BaseWindow;
  BrowserWindow: new (options: BrowserWindowConstructorOptions) => BrowserWindow;
  WebContentsView: new (options: WebContentsViewConstructorOptions) => WebContentsView;
}

export interface StageWindowOptions {
  mode: StageMode;
  /** Every window option of today's stage except `webPreferences`. */
  window: BaseWindowConstructorOptions;
  webPreferences: WebPreferences;
  /** Injected for tests; default `setTimeout` / `clearTimeout`. */
  timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
  /** Crop: called when the settle path re-derived the crop from a size the OS chose. Not from `showCrop`. */
  onCropChange?: (state: StageCropState) => void;
}

export interface StageWindow {
  /** Typed BaseWindow in both modes: the page is reached only through `contents`. */
  readonly window: BaseWindow;
  readonly contents: WebContents;
  readonly mode: StageMode;
  /** Crop: puts the view at viewBoundsFor(cropFor(size, drawn)) now and remembers both. Fill: remembers drawn only. */
  showCrop(size: { width: number; height: number }, drawn: StageDrawnSide): void;
  /** What the page is told: crop is the last shown size and drawn side; fill is the window's current size. */
  cropState(): StageCropState;
  /** Crop: the view's first `did-finish-load`. Fill: the window's `ready-to-show`. Once. */
  onceReadyToShow(listener: () => void): void;
}

/** Whether anything drawn in the window can be on the screen: neither hidden nor minimised. */
export function canBeSeen(
  window: Pick<BaseWindow, "isDestroyed" | "isVisible" | "isMinimized">,
): boolean {
  return !window.isDestroyed() && window.isVisible() && !window.isMinimized();
}

/** How long a size the OS chose must hold before the crop follows it. */
export const STAGE_RESIZE_SETTLE_MS = 250;

const DEFAULT_TIMERS: NonNullable<StageWindowOptions["timers"]> = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createStageWindow(
  classes: StageWindowClasses,
  options: StageWindowOptions,
): StageWindow {
  return options.mode === "crop"
    ? createCropStage(classes, options)
    : createFillStage(classes, options);
}

function createFillStage(classes: StageWindowClasses, options: StageWindowOptions): StageWindow {
  const window = new classes.BrowserWindow({
    ...options.window,
    webPreferences: options.webPreferences,
  });
  let drawn: StageDrawnSide = "bottom";
  return {
    window,
    contents: window.webContents,
    mode: "fill",
    showCrop(_size, side) {
      drawn = side;
    },
    cropState() {
      // The page's own area: `getBounds()` also counts the frame of a solid-docked window.
      const { width, height } = window.getContentBounds();
      return { mode: "fill", width, height, drawn };
    },
    onceReadyToShow(listener) {
      window.once("ready-to-show", listener);
    },
  };
}

function createCropStage(classes: StageWindowClasses, options: StageWindowOptions): StageWindow {
  const timers = options.timers ?? DEFAULT_TIMERS;
  const window = new classes.BaseWindow(options.window);
  const view = new classes.WebContentsView({ webPreferences: options.webPreferences });
  view.setBackgroundColor("#00000000");
  window.contentView.addChildView(view);

  let shown = { width: options.window.width ?? 0, height: options.window.height ?? 0 };
  let drawn: StageDrawnSide = "bottom";
  let settle: unknown = null;

  const cancelSettle = (): void => {
    if (settle === null) return;
    timers.clear(settle);
    settle = null;
  };
  const showCrop = (size: { width: number; height: number }, side: StageDrawnSide): void => {
    cancelSettle();
    // Remember the size the view really shows (clamped), never the one asked for.
    const crop = cropFor(size, side);
    shown = { width: crop.width, height: crop.height };
    drawn = side;
    view.setBounds(viewBoundsFor(crop));
  };
  showCrop(shown, drawn);

  window.on("resize", () => {
    const real = window.getBounds();
    if (real.width === shown.width && real.height === shown.height) return;
    cancelSettle();
    settle = timers.set(() => {
      settle = null;
      const now = window.getBounds();
      if (now.width === shown.width && now.height === shown.height) return;
      showCrop({ width: now.width, height: now.height }, drawn);
      options.onCropChange?.({ mode: "crop", width: shown.width, height: shown.height, drawn });
    }, STAGE_RESIZE_SETTLE_MS);
  });
  // A BaseWindow does not push its focus into a page the way a BrowserWindow does, and its first
  // focus target is the content container: without this his keys can go nowhere after a summon.
  window.on("focus", () => {
    if (!view.webContents.isDestroyed()) view.webContents.focus();
  });
  window.on("closed", () => {
    cancelSettle();
    // A view's page is not closed with its window.
    if (!view.webContents.isDestroyed()) view.webContents.close();
  });

  return {
    window,
    contents: view.webContents,
    mode: "crop",
    showCrop,
    cropState() {
      return { mode: "crop", width: shown.width, height: shown.height, drawn };
    },
    onceReadyToShow(listener) {
      view.webContents.once("did-finish-load", listener);
    },
  };
}
