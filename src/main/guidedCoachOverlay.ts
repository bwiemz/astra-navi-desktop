import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { app, BrowserWindow, ipcMain, screen } from "electron";
import {
  findProtectedGameTarget,
  type AntiCheatBoundaryGuard,
} from "../core/antiCheatGuard.ts";
import { writeFileDurably } from "../core/durableFile.ts";
import type { CoachBounds, CoachOverlayPayload, CoachPractice } from "../core/guidedCoach.ts";
import { userCacheDir } from "../core/transientDirs.ts";
import type { LinuxDesktopEnvironment } from "./kwin.ts";
import { attachNavigationGuards, buildHardenedWebPreferences } from "./windowSecurity.ts";

const execFileAsync = promisify(execFile);

export const COACH_OVERLAY_WINDOW_TITLE = "Astra Navi Guided Coach";
const KWIN_COACH_OVERLAY_PLUGIN = "astra-navi-coach-overlay-helper";

export type CoachOverlayBackend = "electron-overlay" | "kwin-wayland" | "wayland-fallback";

export interface CoachOverlayRenderPayload {
  sessionId: string;
  active: boolean;
  stepIndex: number;
  totalSteps: number;
  label: string;
  title: string;
  instruction: string;
  /** Verified target highlight box translated into overlay-local coordinates (`null` when ungrounded). */
  targetRect: CoachBounds | null;
  windowTitle: string | null;
  targetVerified: boolean;
  ariaAnnouncement: string;
  reanchorRequired: boolean;
  viewport: { width: number; height: number };
  /** False when OS compositor transparency is unavailable, activating opaque-canvas fallback (`EM-5b`). */
  compositorTransparent?: boolean;
  /** Present while the card walks a practice lesson (phase 9 E1): her line, if any, shows on it. */
  practice?: Pick<CoachPractice, "lessonId" | "name" | "say" | "asking">;
}

/** The practice as the display-only card shows it: its line and question, never its buttons. */
function overlayPractice(
  practice: CoachPractice,
): NonNullable<CoachOverlayRenderPayload["practice"]> {
  return {
    lessonId: practice.lessonId,
    name: practice.name,
    ...(typeof practice.say === "string" && practice.say !== "" ? { say: practice.say } : {}),
    ...(practice.asking ? { asking: practice.asking } : {}),
  };
}

export interface CoachOverlayWindowLike {
  readonly webContents: {
    send(channel: string, payload: unknown): void;
    setWindowOpenHandler(handler: () => { action: "deny" }): void;
    on(event: string, listener: (...args: unknown[]) => void): unknown;
  };
  isDestroyed(): boolean;
  setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }): void;
  setAlwaysOnTop(flag: boolean, level?: string): void;
  setVisibleOnAllWorkspaces(visible: boolean, options?: { visibleOnFullScreen?: boolean }): void;
  setBounds(bounds: CoachBounds, animate?: boolean): void;
  setSize(width: number, height: number): void;
  getSize(): number[];
  setResizable(resizable: boolean): void;
  setMinimumSize(width: number, height: number): void;
  setMaximumSize(width: number, height: number): void;
  showInactive(): void;
  hide(): void;
  destroy(): void;
  once(event: string, listener: () => void): unknown;
  on(event: string, listener: () => void): unknown;
  loadURL(url: string): Promise<void> | void;
}

export interface GuidedCoachOverlayWindowOptions {
  appOrigin: string;
  linuxDesktopEnv: LinuxDesktopEnvironment | null;
  antiCheatGuard?: AntiCheatBoundaryGuard | null;
  /** Optional idle teardown timeout in ms (default: 120_000 ms). */
  idleTeardownMs?: number;
  onVisibilityChanged?: (visible: boolean, rect: CoachBounds | null) => void;
  onBlocked?: (reason: "anti-cheat" | "fullscreen-game" | "hands-off", detail: string) => void;
  /** Injectable test hooks for deterministic offline unit testing without a live Electron GUI. */
  createWindow?: (options: Record<string, unknown>) => CoachOverlayWindowLike;
  getTargetWorkArea?: (targetRect: CoachBounds | null) => CoachBounds;
  installKwinOverlayHelper?: (options: {
    appId: string;
    title: string;
    scriptPath: string;
    ownPid: number;
  }) => Promise<(() => Promise<void>) | null>;
  registerIpcReady?: (
    handler: (sender: unknown) => CoachOverlayRenderPayload | null,
  ) => void;
}

function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[^ -~]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * Generates an independent KDE Plasma 6 Wayland KWin placement helper for the lazy
 * screen-wide `GuidedCoachOverlayWindow` (`astra-navi-coach-overlay-helper`).
 * Zero `print()`/`console.*`, all handlers in `try/catch`, never touches `workspace.activeWindow`.
 */
export function buildKwinCoachOverlayHelperScript(options: {
  appId: string;
  title: string;
  ownPid?: number;
}): string {
  const safePid =
    typeof options.ownPid === "number" && Number.isFinite(options.ownPid) && options.ownPid > 0
      ? Math.trunc(options.ownPid)
      : 0;
  return `(function () {
  var APP_ID = ${asciiJson(options.appId)};
  var TITLE = ${asciiJson(options.title)};
  var OWN_PID = ${safePid};
  var adopted = [];

  function everyWindow() {
    try {
      return workspace.windowList ? workspace.windowList() : workspace.clientList();
    } catch (e) {
      return [];
    }
  }

  function isOwnApp(w) {
    try {
      if (!w || w.deleted) return false;
      if (OWN_PID > 0 && w.pid === OWN_PID) return true;
      return String(w.resourceClass) === APP_ID;
    } catch (e) {
      return false;
    }
  }

  function isCoachOverlay(w) {
    try {
      return isOwnApp(w) && String(w.caption) === TITLE;
    } catch (e) {
      return false;
    }
  }

  function place(w) {
    try {
      if (!w || w.deleted) return;
      var area = null;
      try {
        var active = workspace.activeWindow;
        var targetScreen = active && !active.deleted && !isOwnApp(active) && active.output
          ? active.output
          : workspace.activeScreen;
        if (targetScreen && workspace.currentDesktop !== undefined) {
          area = workspace.clientArea(KWin.PlacementArea, targetScreen, workspace.currentDesktop);
        }
      } catch (e1) {}
      if (!area) {
        area = workspace.clientArea(KWin.PlacementArea, w);
      }
      if (!area || !(area.width > 0) || !(area.height > 0)) return;
      w.frameGeometry = {
        x: Math.round(area.x),
        y: Math.round(area.y),
        width: Math.round(area.width),
        height: Math.round(area.height)
      };
    } catch (e) {}
  }

  function adopt(w) {
    try {
      var id = String(w.internalId);
      if (adopted.indexOf(id) !== -1) {
        place(w);
        return;
      }
      adopted.push(id);
      if (adopted.length > 16) adopted.shift();
      w.keepAbove = true;
      w.skipTaskbar = true;
      w.skipPager = true;
      w.skipSwitcher = true;
      w.onAllDesktops = true;
      place(w);
    } catch (e) {}
  }

  function consider(w) {
    try {
      if (!isOwnApp(w)) return;
      if (isCoachOverlay(w)) adopt(w);
      else if (!String(w.caption) && w.captionChanged && w.captionChanged.connect) {
        w.captionChanged.connect(function () {
          if (isCoachOverlay(w)) adopt(w);
        });
      }
    } catch (e) {}
  }

  var existing = everyWindow();
  for (var i = 0; i < existing.length; i++) consider(existing[i]);
  var added = workspace.windowAdded || workspace.clientAdded;
  if (added && added.connect) added.connect(consider);
})();
`;
}

async function callKwinScripting(method: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "dbus-send",
    [
      "--session",
      "--print-reply",
      "--dest=org.kde.KWin",
      "/Scripting",
      `org.kde.kwin.Scripting.${method}`,
      ...args.map((arg) => `string:${arg}`),
    ],
    { timeout: 5000 },
  );
  return stdout;
}

async function defaultInstallKwinCoachOverlayHelper(options: {
  appId: string;
  title: string;
  scriptPath: string;
  ownPid: number;
}): Promise<(() => Promise<void>) | null> {
  const remove = async (): Promise<void> => {
    await callKwinScripting("unloadScript", KWIN_COACH_OVERLAY_PLUGIN).catch(() => undefined);
    await rm(options.scriptPath, { force: true }).catch(() => undefined);
  };
  try {
    await mkdir(dirname(options.scriptPath), { recursive: true, mode: 0o700 });
    await writeFileDurably(
      options.scriptPath,
      buildKwinCoachOverlayHelperScript(options),
      0o600,
    );
    await callKwinScripting("unloadScript", KWIN_COACH_OVERLAY_PLUGIN).catch(() => undefined);
    const reply = await callKwinScripting(
      "loadScript",
      options.scriptPath,
      KWIN_COACH_OVERLAY_PLUGIN,
    );
    const id = Number(/int32\s+(-?\d+)/.exec(reply)?.[1] ?? Number.NaN);
    if (!Number.isInteger(id) || id < 0) {
      throw new Error(`KWin refused coach overlay helper (reply: ${reply.trim()})`);
    }
    await callKwinScripting("start");
    return remove;
  } catch {
    await rm(options.scriptPath, { force: true }).catch(() => undefined);
    return null;
  }
}

/** Translates global desktop coordinates into overlay-window-local coordinates cleanly. */
export function translateRectToOverlayLocal(
  targetRect: CoachBounds | null,
  overlayBounds: CoachBounds,
): CoachBounds | null {
  if (!targetRect) return null;
  const x = Math.round(targetRect.x - overlayBounds.x);
  const y = Math.round(targetRect.y - overlayBounds.y);
  const width = Math.max(8, Math.round(targetRect.width));
  const height = Math.max(8, Math.round(targetRect.height));
  // Ensure translated box intersects the overlay viewport.
  if (x + width <= 0 || y + height <= 0 || x >= overlayBounds.width || y >= overlayBounds.height) {
    return null;
  }
  const clampedX = Math.max(0, Math.min(overlayBounds.width - 8, x));
  const clampedY = Math.max(0, Math.min(overlayBounds.height - 8, y));
  const clampedW = Math.max(8, Math.min(overlayBounds.width - clampedX, width));
  const clampedH = Math.max(8, Math.min(overlayBounds.height - clampedY, height));
  return { x: clampedX, y: clampedY, width: clampedW, height: clampedH };
}

/**
 * Lazy, screen-wide, click-through, non-focusable Electron `BrowserWindow` for `GuidedCoach` (`O-3b`).
 *
 * Security & gaming invariants:
 * 1. ZERO window spawned at boot or while idle — created lazily ONLY while a coaching step is active.
 * 2. Uses `buildHardenedWebPreferences`, strict CSP (`coach.html`), read-only preload (`coach.cjs`),
 *    `attachNavigationGuards` locked to `["/coach.html"]`, `focusable: false`, `showInactive()`, and
 *    `setIgnoreMouseEvents(true, { forward: true })`.
 * 3. Immediately DESTROYS the `BrowserWindow` (never lingers hidden) whenever:
 *    - `AntiCheatBoundaryGuard` locks or payload targets a protected game
 *    - Fullscreen game mode activates (`setGameActive(true)`)
 *    - Hands-Off activates (`setHandsOff(true)`)
 *    - Coaching session ends (`showStep(null)` / `active: false`)
 *    - Idle timeout expires or `dispose()` is called
 */
export class GuidedCoachOverlayWindow {
  private readonly options: GuidedCoachOverlayWindowOptions;
  private window: CoachOverlayWindowLike | null = null;
  private windowReady = false;
  private ipcRegistered = false;
  private ipcRegisteredViaElectron = false;
  private disposed = false;
  private handsOff = false;
  private gameActive = false;
  private latestPayload: CoachOverlayRenderPayload | null = null;
  private lastWorkArea: CoachBounds | null = null;
  private removeKwinHelper: (() => Promise<void>) | null = null;
  private guardUnsub: (() => void) | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  readonly backend: CoachOverlayBackend;

  constructor(options: GuidedCoachOverlayWindowOptions) {
    this.options = options;
    this.backend = options.linuxDesktopEnv?.isKdeWayland
      ? "kwin-wayland"
      : process.platform === "linux" && options.linuxDesktopEnv?.sessionType === "wayland"
        ? "wayland-fallback"
        : "electron-overlay";

    if (options.antiCheatGuard) {
      this.guardUnsub = options.antiCheatGuard.onLockChange((locked) => {
        if (locked) {
          void this.teardown("anti-cheat", "Destroyed coach overlay: Anti-Cheat Game Mode locked.");
        }
      });
    }
  }

  get hasWindow(): boolean {
    return this.window !== null && !this.window.isDestroyed();
  }

  get visible(): boolean {
    return this.hasWindow && this.latestPayload !== null && this.latestPayload.active;
  }

  get rect(): CoachBounds | null {
    return this.lastWorkArea ? { ...this.lastWorkArea } : null;
  }

  get currentPayload(): CoachOverlayRenderPayload | null {
    return this.latestPayload
      ? {
          ...this.latestPayload,
          targetRect: this.latestPayload.targetRect ? { ...this.latestPayload.targetRect } : null,
          viewport: { ...this.latestPayload.viewport },
        }
      : null;
  }

  registerIpc(): void {
    if (this.ipcRegistered) return;
    this.ipcRegistered = true;
    if (this.options.registerIpcReady) {
      this.options.registerIpcReady((sender) => {
        if (!this.window || this.window.isDestroyed() || sender !== this.window.webContents) {
          return null;
        }
        return this.currentPayload;
      });
      return;
    }
    this.ipcRegisteredViaElectron = true;
    ipcMain.handle("coach-overlay:ready", (event): CoachOverlayRenderPayload | null => {
      if (!this.window || this.window.isDestroyed() || event.sender !== this.window.webContents) {
        return null;
      }
      return this.currentPayload;
    });
  }

  async setHandsOff(enabled: boolean): Promise<void> {
    this.handsOff = enabled;
    if (enabled) {
      await this.teardown("hands-off", "Destroyed coach overlay: Hands-Off mode enabled.");
    }
  }

  async setGameActive(active: boolean): Promise<void> {
    this.gameActive = active;
    if (active) {
      await this.teardown(
        "fullscreen-game",
        "Destroyed coach overlay: fullscreen game mode active.",
      );
    }
  }

  /**
   * Displays or updates the screen-wide click-through overlay for an active coaching step,
   * or immediately destroys the window when `payload` is null / inactive / blocked.
   */
  async showStep(payload: CoachOverlayPayload | null): Promise<boolean> {
    if (this.disposed) return false;

    if (!payload || !payload.active) {
      await this.destroyWindowAndClear();
      return false;
    }

    if (this.handsOff) {
      await this.teardown("hands-off", "Refused coach overlay while Hands-Off is active.");
      return false;
    }
    if (this.gameActive) {
      await this.teardown(
        "fullscreen-game",
        "Refused coach overlay while fullscreen game mode is active.",
      );
      return false;
    }
    if (this.options.antiCheatGuard?.isVirtualHidLocked()) {
      await this.teardown(
        "anti-cheat",
        "Refused coach overlay while Anti-Cheat boundary guard is locked.",
      );
      return false;
    }
    const protectedHit = findProtectedGameTarget(
      payload.title,
      payload.label,
      payload.windowTitle,
      payload.highlight?.windowTitle,
    );
    if (protectedHit) {
      await this.teardown(
        "anti-cheat",
        `Refused coach overlay targeting protected game "${protectedHit.target}" (${protectedHit.antiCheat}).`,
      );
      return false;
    }

    this.registerIpc();
    const workArea = this.resolveTargetWorkArea(payload.targetRect);
    this.lastWorkArea = workArea;
    const localTargetRect = translateRectToOverlayLocal(payload.targetRect, workArea);

    this.latestPayload = {
      sessionId: payload.sessionId,
      active: true,
      stepIndex: payload.stepIndex,
      totalSteps: payload.totalSteps,
      label: payload.label,
      title: payload.title,
      instruction: payload.instruction,
      targetRect: localTargetRect,
      windowTitle: payload.windowTitle,
      targetVerified: payload.targetVerified && localTargetRect !== null,
      ariaAnnouncement: payload.ariaAnnouncement,
      reanchorRequired: payload.reanchorRequired,
      viewport: { width: workArea.width, height: workArea.height },
      ...(payload.practice ? { practice: overlayPractice(payload.practice) } : {}),
    };

    if (this.backend === "kwin-wayland" && !this.removeKwinHelper) {
      const installFn =
        this.options.installKwinOverlayHelper ?? defaultInstallKwinCoachOverlayHelper;
      this.removeKwinHelper = await installFn({
        appId: typeof app?.getName === "function" ? app.getName() : "astra-navi-desktop",
        title: COACH_OVERLAY_WINDOW_TITLE,
        scriptPath: join(userCacheDir(), "kwin-coach-overlay-helper.js"),
        ownPid: process.pid,
      });
      if (this.disposed || this.handsOff || this.gameActive) {
        await this.destroyWindowAndClear();
        return false;
      }
    }

    const win = this.ensureWindow(workArea);
    if (!win || win.isDestroyed()) return false;

    this.applyClickThroughAndTopmost(win);
    this.applyBounds(win, workArea);
    if (this.windowReady) {
      win.showInactive();
    }
    this.sendPayload(win, this.latestPayload);
    this.options.onVisibilityChanged?.(true, workArea);
    this.armIdleTimer();
    return true;
  }

  /** Immediately destroys the overlay window and unloads KWin helper when coaching stops or goes idle. */
  async destroyWindowAndClear(): Promise<void> {
    this.clearIdleTimer();
    const wasVisible = this.visible;
    this.latestPayload = null;
    const win = this.window;
    this.window = null;
    this.windowReady = false;
    if (win && !win.isDestroyed()) {
      try {
        win.webContents.send("coach-overlay:update", null);
      } catch {
        // ignore
      }
      try {
        win.destroy();
      } catch {
        // already destroyed
      }
    }
    const removeKwin = this.removeKwinHelper;
    this.removeKwinHelper = null;
    if (removeKwin) {
      await removeKwin().catch(() => undefined);
    }
    if (wasVisible) {
      this.options.onVisibilityChanged?.(false, null);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.ipcRegisteredViaElectron) {
      this.ipcRegisteredViaElectron = false;
      this.ipcRegistered = false;
      try {
        ipcMain.removeHandler?.("coach-overlay:ready");
      } catch {
        // ignore in mocked Electron harnesses
      }
    }
    if (this.guardUnsub) {
      this.guardUnsub();
      this.guardUnsub = null;
    }
    await this.destroyWindowAndClear();
  }

  private async teardown(
    reason: "anti-cheat" | "fullscreen-game" | "hands-off",
    detail: string,
  ): Promise<void> {
    await this.destroyWindowAndClear();
    this.options.onBlocked?.(reason, detail);
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    const timeoutMs = Math.max(500, this.options.idleTeardownMs ?? 120_000);
    this.idleTimer = setTimeout(() => {
      void this.destroyWindowAndClear();
    }, timeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private resolveTargetWorkArea(targetRect: CoachBounds | null): CoachBounds {
    if (this.options.getTargetWorkArea) {
      return { ...this.options.getTargetWorkArea(targetRect) };
    }
    try {
      if (targetRect) {
        const display = screen.getDisplayMatching(targetRect);
        if (display?.workArea && display.workArea.width > 0 && display.workArea.height > 0) {
          return { ...display.workArea };
        }
      }
      const cursor = screen.getCursorScreenPoint();
      const nearest = screen.getDisplayNearestPoint(cursor);
      if (nearest?.workArea && nearest.workArea.width > 0 && nearest.workArea.height > 0) {
        return { ...nearest.workArea };
      }
    } catch {
      // Fallback to primary display.
    }
    const primary = screen.getPrimaryDisplay().workArea;
    return { ...primary };
  }

  private applyClickThroughAndTopmost(win: CoachOverlayWindowLike): void {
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
      // Explicitly false for visibleOnFullScreen so overlay NEVER paints over fullscreen games!
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
    } catch {
      try {
        win.setVisibleOnAllWorkspaces(true);
      } catch {
        // ignore
      }
    }
  }

  private applyBounds(win: CoachOverlayWindowLike, workArea: CoachBounds): void {
    try {
      if (this.backend === "kwin-wayland") {
        const cur = win.getSize();
        if (cur[0] !== workArea.width || cur[1] !== workArea.height) {
          win.setResizable(true);
          win.setMinimumSize(1, 1);
          win.setMaximumSize(0, 0);
          win.setSize(workArea.width, workArea.height);
          win.setMinimumSize(workArea.width, workArea.height);
          win.setMaximumSize(workArea.width, workArea.height);
          win.setResizable(false);
        }
      } else {
        win.setBounds(workArea, false);
      }
    } catch {
      // ignore transient display metrics errors
    }
  }

  private ensureWindow(workArea: CoachBounds): CoachOverlayWindowLike | null {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const isPackaged = typeof app?.isPackaged === "boolean" ? app.isPackaged : false;
    const ctorOptions = {
      x: workArea.x,
      y: workArea.y,
      width: workArea.width,
      height: workArea.height,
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
      title: COACH_OVERLAY_WINDOW_TITLE,
      webPreferences: buildHardenedWebPreferences({
        preload: join(import.meta.dirname, "../preload/coach.cjs"),
        isPackaged,
        backgroundThrottling: true,
      }),
    };

    const win: CoachOverlayWindowLike = this.options.createWindow
      ? this.options.createWindow(ctorOptions)
      : (new BrowserWindow(ctorOptions) as unknown as CoachOverlayWindowLike);

    this.window = win;
    this.windowReady = false;
    this.applyClickThroughAndTopmost(win);

    attachNavigationGuards(win.webContents as Parameters<typeof attachNavigationGuards>[0], {
      kind: "app-origin",
      appOrigin: this.options.appOrigin,
      allowedPathnames: ["/coach.html"],
    });

    win.once("ready-to-show", () => {
      this.windowReady = true;
      if (this.window !== win || win.isDestroyed()) return;
      this.applyClickThroughAndTopmost(win);
      this.sendPayload(win, this.latestPayload);
      if (this.latestPayload?.active && !this.disposed) {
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
      }
    });

    void win.loadURL(`${this.options.appOrigin}/coach.html`);
    return win;
  }

  private sendPayload(
    win: CoachOverlayWindowLike,
    payload: CoachOverlayRenderPayload | null,
  ): void {
    try {
      if (!win.isDestroyed()) {
        win.webContents.send("coach-overlay:update", payload);
      }
    } catch {
      // ignore if closing
    }
  }
}
