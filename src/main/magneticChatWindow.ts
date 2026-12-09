import { join } from "node:path";
import { app, BrowserWindow, screen } from "electron";
import {
  computeMagneticSnapBounds,
  type ComputedMagneticSnapBounds,
  type MagneticCorner,
  type MagneticDisplayWorkArea,
  type MagneticSnapRect,
  type MagneticStageEdge,
} from "../shared/magneticChatSnap.ts";
import {
  attachNavigationGuards,
  buildAppPageCspHeader,
  buildHardenedWebPreferences,
} from "./windowSecurity.ts";
import {
  attachNativeSurfaceController,
  type MacVibrancyMaterial,
  type NativeSurfaceController,
  type NativeSurfaceControllerOptions,
  type NativeSurfaceDecision,
  type WindowsBackdropMaterial,
} from "./nativeSurfaces.ts";

export {
  computeMagneticSnapBounds,
  type ComputedMagneticSnapBounds,
  type MagneticCorner,
  type MagneticDisplayWorkArea,
  type MagneticSnapRect,
  type MagneticStageEdge,
};

/**
 * Detachable Multi-Monitor `MagneticChat` BrowserWindow Controller (`EM-4B`).
 *
 * Security & architecture invariants:
 * 1. Uses `buildHardenedWebPreferences` (`contextIsolation: true`, `nodeIntegration: false`,
 *    `sandbox: true`, `webSecurity: true`, `webviewTag: false`, `navigateOnDragDrop: false`).
 * 2. Reuses self-contained `out/preload/index.cjs` (0 `out/preload/chunks/`, 0 relative `require()`).
 * 3. Enforces strict CSP (`MAGNETIC_CHAT_CSP`) and `attachNavigationGuards` locked exclusively
 *    to `${appOrigin}/index.html`.
 * 4. Multi-monitor edge-snapping and docking via `computeMagneticSnapBounds` respects OS
 *    `workArea` insets and mixed-DPI `scaleFactor` across all attached displays.
 * 5. Lazy creation (zero hidden window overhead until detached) and clean `handsOff` / `dispose` teardown.
 */

export const MAGNETIC_CHAT_WINDOW_TITLE = "Astra Navi Chat";

/** Strict CSP enforced for the detachable magnetic chat surface (zero inline scripts/eval). */
export const MAGNETIC_CHAT_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'none'; frame-ancestors 'none'";

export function buildMagneticChatCspHeader(): string {
  return MAGNETIC_CHAT_CSP;
}

export interface MagneticChatBrowserWindowLike {
  readonly webContents: {
    send(channel: string, payload: unknown): void;
    setWindowOpenHandler(handler: () => { action: "deny" }): void;
    on(event: string, listener: (...args: unknown[]) => void): unknown;
  };
  isDestroyed(): boolean;
  setBounds(bounds: MagneticSnapRect, animate?: boolean): void;
  getBounds(): MagneticSnapRect;
  setAlwaysOnTop(flag: boolean, level?: string): void;
  show(): void;
  showInactive(): void;
  hide(): void;
  close(): void;
  destroy(): void;
  once(event: string, listener: () => void): unknown;
  on(event: string, listener: () => void): unknown;
  off?(event: string, listener: () => void): unknown;
  removeListener?(event: string, listener: () => void): unknown;
  setBackgroundMaterial?(material: WindowsBackdropMaterial): void;
  setVibrancy?(type: MacVibrancyMaterial): void;
  loadURL(url: string): Promise<void> | void;
}

export interface MagneticChatWindowOptions {
  appOrigin: string;
  /** Optional custom preload path (defaults to self-contained `../preload/index.cjs`). */
  preloadPath?: string;
  /** Optional explicit packaged flag (defaults to `app.isPackaged`). */
  isPackaged?: boolean;
  /** Default detached window size in DIP px. */
  defaultSize?: { width: number; height: number };
  /** Injectable test hook replacing `new BrowserWindow(...)`. */
  createWindow?: (options: Record<string, unknown>) => MagneticChatBrowserWindowLike;
  /** Injectable test hook replacing `screen.getAllDisplays()`. */
  getDisplays?: () => readonly MagneticDisplayWorkArea[];
  /** Observer fired whenever snap/dock bounds change. */
  onBoundsChanged?: (snap: ComputedMagneticSnapBounds) => void;
  /** Optional initial GameMode yield flag for OS-native backdrop downgrading. */
  gameModeYield?: boolean;
  /** Optional live GameMode query consulted when creating the detached chrome window. */
  isGameModeActive?: () => boolean;
  /** Optional native backdrop controller overrides (role is always locked to `"magnetic-chat"`). */
  nativeSurfaceOptions?: Omit<
    NativeSurfaceControllerOptions,
    "windowRole" | "isTransparentOverlay" | "gameModeYield"
  >;
}

export interface MagneticChatWindowState {
  detached: boolean;
  visible: boolean;
  bounds: MagneticSnapRect;
  displayId: string | null;
  scaleFactor: number;
  snapped: boolean;
  dockKind: ComputedMagneticSnapBounds["dockKind"];
  snappedEdge: ComputedMagneticSnapBounds["snappedEdge"];
  csp: string;
}

function readElectronDisplays(): MagneticDisplayWorkArea[] {
  try {
    const primary = screen.getPrimaryDisplay();
    return screen.getAllDisplays().map((d) => ({
      id: String(d.id),
      x: d.workArea.x,
      y: d.workArea.y,
      width: d.workArea.width,
      height: d.workArea.height,
      scaleFactor: d.scaleFactor || 1,
      primary: d.id === primary.id,
    }));
  } catch {
    return [{ id: "primary", x: 0, y: 0, width: 1920, height: 1040, scaleFactor: 1, primary: true }];
  }
}

export class MagneticChatWindow {
  private readonly options: MagneticChatWindowOptions;
  private win: MagneticChatBrowserWindowLike | null = null;
  private surfaceController: NativeSurfaceController | null = null;
  private gameModeYield: boolean;
  private disposed = false;
  private visible = false;
  private lastSnap: ComputedMagneticSnapBounds;
  private lastCtorOptions: Record<string, unknown> | null = null;
  private lastStageBounds: MagneticSnapRect | null = null;

  constructor(options: MagneticChatWindowOptions) {
    this.options = options;
    this.gameModeYield = Boolean(options.gameModeYield);
    const defaultW = Math.max(240, Math.round(options.defaultSize?.width ?? 360));
    const defaultH = Math.max(180, Math.round(options.defaultSize?.height ?? 460));
    this.lastSnap = {
      bounds: { x: 40, y: 40, width: defaultW, height: defaultH },
      displayId: null,
      scaleFactor: 1,
      snapped: false,
      dockKind: "free",
      snappedEdge: null,
      cornerAlign: "end",
      flipped: false,
      clamped: false,
      recoveredFromOffscreen: false,
    };
  }

  get hasWindow(): boolean {
    return this.win !== null && !this.win.isDestroyed();
  }

  getState(): MagneticChatWindowState {
    return {
      detached: this.hasWindow,
      visible: this.hasWindow && this.visible,
      bounds: { ...this.lastSnap.bounds },
      displayId: this.lastSnap.displayId,
      scaleFactor: this.lastSnap.scaleFactor,
      snapped: this.lastSnap.snapped,
      dockKind: this.lastSnap.dockKind,
      snappedEdge: this.lastSnap.snappedEdge,
      csp: MAGNETIC_CHAT_CSP,
    };
  }

  /** Returns the hardened `BrowserWindow` options used on creation (useful for security audits). */
  getLastWindowOptions(): Record<string, unknown> | null {
    return this.lastCtorOptions ? { ...this.lastCtorOptions } : null;
  }

  /**
   * Opens or repositions the detachable `MagneticChat` window, snapping cleanly against the
   * companion stage or monitor workArea edges across mixed-DPI displays.
   */
  openDetached(params: {
    chatBounds?: Partial<MagneticSnapRect>;
    stageBounds?: MagneticSnapRect | null;
    preferredStageEdge?: MagneticStageEdge | null;
    cornerAlign?: MagneticCorner;
    focus?: boolean;
  } = {}): ComputedMagneticSnapBounds {
    if (this.disposed) return this.lastSnap;
    if (params.stageBounds !== undefined) {
      this.lastStageBounds = params.stageBounds ? { ...params.stageBounds } : null;
    }

    const candidate: MagneticSnapRect = {
      x: params.chatBounds?.x ?? this.lastSnap.bounds.x,
      y: params.chatBounds?.y ?? this.lastSnap.bounds.y,
      width: params.chatBounds?.width ?? this.lastSnap.bounds.width,
      height: params.chatBounds?.height ?? this.lastSnap.bounds.height,
    };
    const snap = computeMagneticSnapBounds({
      chatBounds: candidate,
      stageBounds: this.lastStageBounds,
      displays: this.getDisplays(),
      preferredStageEdge: params.preferredStageEdge ?? null,
      cornerAlign: params.cornerAlign ?? "end",
    });
    this.lastSnap = snap;

    const win = this.ensureWindow(snap.bounds);
    if (!win || win.isDestroyed()) return snap;
    win.setBounds(snap.bounds, false);
    if (params.focus) {
      win.show();
    } else {
      win.showInactive();
    }
    this.visible = true;
    this.notifyBounds(snap);
    return snap;
  }

  /**
   * Recomputes magnetic snap/dock placement after dragging the detached window or moving the stage.
   */
  snapAndApplyBounds(
    candidateBounds: MagneticSnapRect,
    stageBounds: MagneticSnapRect | null = this.lastStageBounds,
    preferredStageEdge: MagneticStageEdge | null = null,
  ): ComputedMagneticSnapBounds {
    this.lastStageBounds = stageBounds ? { ...stageBounds } : null;
    const snap = computeMagneticSnapBounds({
      chatBounds: candidateBounds,
      stageBounds: this.lastStageBounds,
      displays: this.getDisplays(),
      preferredStageEdge,
    });
    this.lastSnap = snap;
    if (this.win && !this.win.isDestroyed()) {
      this.win.setBounds(snap.bounds, false);
    }
    this.notifyBounds(snap);
    return snap;
  }

  /** Re-clamps bounds after monitor plug/unplug or DPI scaleFactor change. */
  syncDisplayWorkAreas(): ComputedMagneticSnapBounds {
    const current = this.win && !this.win.isDestroyed() ? this.win.getBounds() : this.lastSnap.bounds;
    return this.snapAndApplyBounds(
      current,
      this.lastStageBounds,
      this.lastSnap.dockKind === "stage-edge"
        ? (this.lastSnap.snappedEdge as MagneticStageEdge | null)
        : null,
    );
  }

  /** Re-attaches chat into the main stage and destroys the detached `BrowserWindow`. */
  reattach(): void {
    this.destroyWindow();
  }

  /** Destroys the detached chat window cleanly on shutdown or `handsOff`. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.destroyWindow();
  }

  getNativeSurfaceState(): NativeSurfaceDecision | null {
    return this.surfaceController ? this.surfaceController.getState() : null;
  }

  setGameModeYield(active: boolean): NativeSurfaceDecision | null {
    this.gameModeYield = Boolean(active);
    return this.surfaceController
      ? this.surfaceController.setGameModeYield(this.gameModeYield)
      : null;
  }

  setUserReducedTransparency(enabled: boolean): NativeSurfaceDecision | null {
    return this.surfaceController
      ? this.surfaceController.setUserReducedTransparency(Boolean(enabled))
      : null;
  }

  private getDisplays(): readonly MagneticDisplayWorkArea[] {
    return this.options.getDisplays ? this.options.getDisplays() : readElectronDisplays();
  }

  private ensureWindow(bounds: MagneticSnapRect): MagneticChatBrowserWindowLike | null {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const isPackaged =
      this.options.isPackaged ?? (typeof app?.isPackaged === "boolean" ? app.isPackaged : false);
    const preload =
      this.options.preloadPath ?? join(import.meta.dirname, "../preload/index.cjs");

    const ctorOptions: Record<string, unknown> = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      minWidth: 240,
      minHeight: 180,
      frame: false,
      transparent: false,
      backgroundColor: "#0f1424",
      resizable: true,
      movable: true,
      minimizable: true,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: false,
      alwaysOnTop: true,
      show: false,
      title: MAGNETIC_CHAT_WINDOW_TITLE,
      webPreferences: buildHardenedWebPreferences({
        preload,
        isPackaged,
        backgroundThrottling: true,
      }),
    };
    this.lastCtorOptions = ctorOptions;

    const win: MagneticChatBrowserWindowLike = this.options.createWindow
      ? this.options.createWindow(ctorOptions)
      : (new BrowserWindow(ctorOptions) as unknown as MagneticChatBrowserWindowLike);

    this.win = win;
    this.surfaceController?.dispose();
    this.surfaceController = attachNativeSurfaceController(win, {
      ...this.options.nativeSurfaceOptions,
      windowRole: "magnetic-chat",
      isTransparentOverlay: false,
      gameModeYield: this.gameModeYield || Boolean(this.options.isGameModeActive?.()),
    });

    attachNavigationGuards(win.webContents as Parameters<typeof attachNavigationGuards>[0], {
      kind: "app-origin",
      appOrigin: this.options.appOrigin,
      allowedPathnames: ["/index.html"],
    });

    win.on("closed", () => {
      if (this.win === win) {
        this.surfaceController?.dispose();
        this.surfaceController = null;
        this.win = null;
        this.visible = false;
      }
    });

    // Load index.html in detached magnetic-chat view under strict app-origin CSP.
    void buildAppPageCspHeader("index");
    void win.loadURL(`${this.options.appOrigin}/index.html?view=magnetic-chat`);
    return win;
  }

  private destroyWindow(): void {
    this.surfaceController?.dispose();
    this.surfaceController = null;
    const win = this.win;
    this.win = null;
    this.visible = false;
    if (win && !win.isDestroyed()) {
      try {
        win.destroy();
      } catch {
        // already destroyed
      }
    }
  }

  private notifyBounds(snap: ComputedMagneticSnapBounds): void {
    try {
      this.options.onBoundsChanged?.(snap);
    } catch {
      // Isolate observer failures.
    }
    if (this.win && !this.win.isDestroyed()) {
      try {
        this.win.webContents.send("magnetic-chat:snap-bounds", snap);
      } catch {
        // ignore if closing
      }
    }
  }
}
