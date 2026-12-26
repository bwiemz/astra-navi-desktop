import { join } from "node:path";
import { app, BrowserWindow, ipcMain, screen } from "electron";
import { userCacheDir } from "../core/transientDirs.ts";
import {
  computeSubtitleOverlayBounds,
  SUBTITLE_OVERLAY_BOTTOM_MARGIN_PX,
  type LiveSubtitlesOverlayBackend,
  type LiveSubtitlesOverlayPayload,
  type LiveSubtitlesRect,
} from "../shared/liveSubtitles.ts";
import {
  installKwinSubtitlesHelper,
  type LinuxDesktopEnvironment,
} from "./kwin.ts";
import { attachNavigationGuards, buildHardenedWebPreferences } from "./windowSecurity.ts";

export const SUBTITLES_WINDOW_TITLE = "Astra Navi Subtitles";

/** Hidden this long, the window is closed: it keeps a process of its own, and is soon made again. */
const IDLE_TEARDOWN_MS = 60_000;

export interface SubtitlesOverlayTarget {
  readonly backend: LiveSubtitlesOverlayBackend;
  readonly visible: boolean;
  readonly rect: LiveSubtitlesRect | null;
  ensureVisible(payload: LiveSubtitlesOverlayPayload): Promise<void>;
  push(payload: LiveSubtitlesOverlayPayload): void;
  reposition(): void;
  hideAndClear(): Promise<void>;
  dispose(): Promise<void>;
}

export interface SubtitlesOverlayWindowOptions {
  appOrigin: string;
  linuxDesktopEnv: LinuxDesktopEnvironment | null;
  onVisibilityChanged?(visible: boolean, rect: LiveSubtitlesRect | null): void;
  /** How long the hidden window is kept for the next subtitles (tests shorten it). */
  idleTeardownMs?: number;
}

const EMPTY_OFF_PAYLOAD: LiveSubtitlesOverlayPayload = {
  visible: false,
  mode: "ja-en",
  dualLine: true,
  state: "off",
  micMuted: false,
  captions: [],
  updatedAtMs: 0,
};

/**
 * Dedicated transparent, always-on-top, non-focusable (`focusable: false`), click-through
 * (`setIgnoreMouseEvents(true, { forward: true })`) Electron overlay window for live subtitles.
 *
 * Security & desktop invariants:
 * - Lazy-created ONLY when live subtitles are actively enabled (zero windows on default boot),
 *   and closed again once they have been off for a minute.
 * - Uses `buildHardenedWebPreferences`, strict CSP (`subtitles.html`), read-only preload, and
 *   `attachNavigationGuards` locked to `["/subtitles.html"]`.
 * - Never calls `.show()` or `.focus()` — strictly `.showInactive()` for zero focus theft.
 * - On KDE Plasma 6 Wayland, installs `astra-navi-subtitles-helper` so KWin places the overlay
 *   at bottom-center of the active display with `keepAbove`, `skipTaskbar`, `skipPager`,
 *   `skipSwitcher`, and `onAllDesktops`, unloading cleanly on pause/disable/quit.
 */
export class SubtitlesOverlayWindow implements SubtitlesOverlayTarget {
  private readonly options: SubtitlesOverlayWindowOptions;
  private window: BrowserWindow | null = null;
  private windowReady = false;
  private removeKwinHelper: (() => Promise<void>) | null = null;
  private kwinInstalling: Promise<void> | null = null;
  private ipcRegistered = false;
  private disposed = false;
  private shown = false;
  private lastRect: LiveSubtitlesRect | null = null;
  private closeTimer: NodeJS.Timeout | null = null;
  private latestPayload: LiveSubtitlesOverlayPayload = { ...EMPTY_OFF_PAYLOAD };

  readonly backend: LiveSubtitlesOverlayBackend;

  constructor(options: SubtitlesOverlayWindowOptions) {
    this.options = options;
    this.backend = options.linuxDesktopEnv?.isKdeWayland
      ? "kwin-wayland"
      : process.platform === "linux" && options.linuxDesktopEnv?.sessionType === "wayland"
        ? "wayland-fallback"
        : "electron-overlay";
  }

  get visible(): boolean {
    return this.shown && this.window !== null && !this.window.isDestroyed();
  }

  get rect(): LiveSubtitlesRect | null {
    if (this.window && !this.window.isDestroyed() && this.backend !== "kwin-wayland") {
      const b = this.window.getBounds();
      if (b.width > 0 && b.height > 0) {
        this.lastRect = { x: b.x, y: b.y, width: b.width, height: b.height };
      }
    }
    return this.lastRect ? { ...this.lastRect } : null;
  }

  registerIpc(): void {
    if (this.ipcRegistered) return;
    this.ipcRegistered = true;
    ipcMain.handle("subtitles:ready", (event): LiveSubtitlesOverlayPayload => {
      if (!this.window || this.window.isDestroyed() || event.sender !== this.window.webContents) {
        return { ...EMPTY_OFF_PAYLOAD };
      }
      return this.clonePayload(this.latestPayload);
    });
  }

  async ensureVisible(payload: LiveSubtitlesOverlayPayload): Promise<void> {
    if (this.disposed) return;
    this.keepWindow();
    this.registerIpc();
    this.latestPayload = this.clonePayload(payload);

    if (this.backend === "kwin-wayland" && !this.removeKwinHelper) {
      await this.installKwinAnchor();
      if (this.disposed) return;
    }

    const win = this.ensureWindow();
    if (!win || win.isDestroyed()) return;

    this.applyClickThroughAndTopmost(win);
    this.applyBounds(win);

    if (!this.shown) {
      this.shown = true;
      if (this.windowReady) {
        win.showInactive();
      }
      this.options.onVisibilityChanged?.(true, this.rect);
    }
    this.sendPayload(win, this.latestPayload);
  }

  push(payload: LiveSubtitlesOverlayPayload): void {
    if (this.disposed) return;
    this.latestPayload = this.clonePayload(payload);
    if (!this.window || this.window.isDestroyed()) return;
    this.sendPayload(this.window, this.latestPayload);
  }

  reposition(): void {
    if (this.disposed || !this.window || this.window.isDestroyed()) return;
    this.applyBounds(this.window);
  }

  async hideAndClear(): Promise<void> {
    this.latestPayload = {
      ...EMPTY_OFF_PAYLOAD,
      mode: this.latestPayload.mode,
      dualLine: this.latestPayload.dualLine,
      updatedAtMs: Date.now(),
    };
    const wasShown = this.shown;
    this.shown = false;
    if (this.window && !this.window.isDestroyed()) {
      this.sendPayload(this.window, this.latestPayload);
      this.window.hide();
      this.keepWindow();
      this.closeTimer = setTimeout(
        () => this.destroyWindow(),
        this.options.idleTeardownMs ?? IDLE_TEARDOWN_MS,
      );
      this.closeTimer.unref();
    }
    await this.uninstallKwinAnchor();
    if (wasShown) {
      this.options.onVisibilityChanged?.(false, this.rect);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.shown = false;
    this.latestPayload = { ...EMPTY_OFF_PAYLOAD };
    this.keepWindow();
    this.destroyWindow();
    await this.uninstallKwinAnchor();
  }

  private keepWindow(): void {
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = null;
  }

  private destroyWindow(): void {
    const win = this.window;
    this.window = null;
    this.windowReady = false;
    if (win && !win.isDestroyed()) {
      try {
        win.destroy();
      } catch {
        // already destroyed
      }
    }
  }

  private clonePayload(payload: LiveSubtitlesOverlayPayload): LiveSubtitlesOverlayPayload {
    return {
      ...payload,
      captions: payload.captions.map((c) => ({ ...c })),
    };
  }

  private activeDisplayWorkArea(): LiveSubtitlesRect {
    try {
      const cursor = screen.getCursorScreenPoint();
      const display = screen.getDisplayNearestPoint(cursor);
      if (display?.workArea && display.workArea.width > 0 && display.workArea.height > 0) {
        return { ...display.workArea };
      }
    } catch {
      // Fallback to primary display.
    }
    const primary = screen.getPrimaryDisplay().workArea;
    return { ...primary };
  }

  private computeTargetRect(): LiveSubtitlesRect {
    return computeSubtitleOverlayBounds(this.activeDisplayWorkArea(), {
      bottomMarginPx: SUBTITLE_OVERLAY_BOTTOM_MARGIN_PX,
    });
  }

  private applyClickThroughAndTopmost(win: BrowserWindow): void {
    try {
      win.setIgnoreMouseEvents(true, { forward: true });
    } catch {
      // ignore on unsupported platforms
    }
    try {
      win.setAlwaysOnTop(true, "screen-saver");
    } catch {
      try {
        win.setAlwaysOnTop(true, "floating");
      } catch {
        // ignore
      }
    }
    try {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch {
      try {
        win.setVisibleOnAllWorkspaces(true);
      } catch {
        // ignore
      }
    }
  }

  private applyBounds(win: BrowserWindow): void {
    const target = this.computeTargetRect();
    this.lastRect = target;
    try {
      if (this.backend === "kwin-wayland") {
        // Wayland forbids client-side positioning; size matches target while KWin anchors (x, y).
        const cur = win.getSize();
        if (cur[0] !== target.width || cur[1] !== target.height) {
          win.setResizable(true);
          win.setMinimumSize(1, 1);
          win.setMaximumSize(0, 0);
          win.setSize(target.width, target.height);
          win.setMinimumSize(target.width, target.height);
          win.setMaximumSize(target.width, target.height);
          win.setResizable(false);
        }
      } else {
        win.setBounds(target, false);
      }
    } catch {
      // ignore transient display metrics errors
    }
  }

  private ensureWindow(): BrowserWindow | null {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const rect = this.computeTargetRect();
    this.lastRect = rect;
    const win = new BrowserWindow({
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      title: SUBTITLES_WINDOW_TITLE,
      webPreferences: buildHardenedWebPreferences({
        preload: join(import.meta.dirname, "../preload/subtitles.cjs"),
        isPackaged: app.isPackaged,
        backgroundThrottling: false,
      }),
    });
    this.window = win;
    this.windowReady = false;
    this.applyClickThroughAndTopmost(win);

    attachNavigationGuards(win.webContents, {
      kind: "app-origin",
      appOrigin: this.options.appOrigin,
      allowedPathnames: ["/subtitles.html"],
    });

    win.once("ready-to-show", () => {
      this.windowReady = true;
      if (this.window !== win || win.isDestroyed()) return;
      this.applyClickThroughAndTopmost(win);
      this.sendPayload(win, this.latestPayload);
      if (this.shown && !this.disposed) {
        win.showInactive();
      }
    });

    win.webContents.on("did-finish-load", () => {
      if (this.window !== win || win.isDestroyed()) return;
      this.sendPayload(win, this.latestPayload);
    });

    win.on("closed", () => {
      if (this.window === win) {
        this.window = null;
        this.windowReady = false;
        this.shown = false;
      }
    });

    void win.loadURL(`${this.options.appOrigin}/subtitles.html`);
    return win;
  }

  private sendPayload(win: BrowserWindow, payload: LiveSubtitlesOverlayPayload): void {
    try {
      if (!win.isDestroyed()) {
        win.webContents.send("subtitles:update", payload);
      }
    } catch {
      // ignore if window closing
    }
  }

  private async installKwinAnchor(): Promise<void> {
    if (this.removeKwinHelper) return;
    if (this.kwinInstalling) {
      await this.kwinInstalling;
      return;
    }
    const task = (async () => {
      const remove = await installKwinSubtitlesHelper({
        appId: app.getName(),
        title: SUBTITLES_WINDOW_TITLE,
        scriptPath: join(userCacheDir(), "kwin-subtitles-helper.js"),
        bottomMarginPx: SUBTITLE_OVERLAY_BOTTOM_MARGIN_PX,
        ownPid: process.pid,
      });
      if (this.disposed) {
        if (remove) await remove().catch(() => undefined);
      } else {
        this.removeKwinHelper = remove;
      }
    })();
    this.kwinInstalling = task;
    try {
      await task;
    } finally {
      if (this.kwinInstalling === task) this.kwinInstalling = null;
    }
  }

  private async uninstallKwinAnchor(): Promise<void> {
    if (this.kwinInstalling) {
      await this.kwinInstalling.catch(() => undefined);
    }
    const remove = this.removeKwinHelper;
    this.removeKwinHelper = null;
    if (remove) {
      await remove().catch(() => undefined);
    }
  }
}
