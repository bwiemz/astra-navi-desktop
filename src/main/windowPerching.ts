import * as electron from "electron";
import type { BrowserWindow } from "electron";
import { PRIVATE_WINDOW_TITLE, type DesktopLayout, type WindowDetail } from "../core/desktop.ts";
import type { ExclusionPolicy } from "../core/exclusionPolicy.ts";
import { isPrivate } from "../core/watch.ts";
import {
  DEFAULT_PERCH_OFF_DETAIL,
  DEFAULT_PERCH_TELEMETRY,
  WindowPerchEngine,
  formatPerchStatusDetail,
  normalizeWindowRectToDip,
  resolveDisplayForRect,
  resolvePerchPauseReason,
  type PerchAnchor,
  type PerchBackend,
  type PerchDisplay,
  type PerchPauseReason,
  type PerchPoint,
  type PerchRect,
  type PerchState,
  type PerchStatus,
  type PerchTargetWindow,
  type PerchTelemetry,
  type WindowPerchEngineOptions,
} from "../shared/windowPerching.ts";
import type { StageAnchor } from "../shared/workPresence.ts";
import { KwinPerchBridge, type KwinPerchActiveWindow, type KwinPerchEvent } from "./kwin.ts";
import type { LinuxInputRegionController } from "./linuxInputRegion.ts";
import {
  defaultWaylandCompositorBridgeRegistry,
  detectWaylandCompositor,
  type WaylandCompositorBackendKind,
  type WaylandCompositorBridgeRegistry,
  type WaylandDegradationMode,
} from "./waylandCompositorBridge.ts";

const DEFAULT_OWN_APPS = [
  "astra-navi",
  "astra-navi-desktop",
  "ai-chan",
  "ai-chan-desktop",
  "electron",
];

const ANIMATION_INTERVAL_MS = 33; // ~30Hz smooth glide while moving; 0Hz when settled.
const VISIT_ANIMATION_INTERVAL_MS = 16; // ~60Hz while she flies to a work window and back.
const VISIT_ARRIVED_PX = 1.5;
const CURSOR_POLL_MS = 45;
const LAYOUT_POLL_IDLE_MS = 360;
const LAYOUT_POLL_CARRY_MS = 110;
const CARRY_BOOST_WINDOW_MS = 900;
/** RB67: how long a resize on a bridge that anchors in the compositor waits for its report. */
const STAGE_REPORT_TIMEOUT_MS = 250;

export interface PerchGateState {
  enabled: boolean;
  windowVisible: boolean;
  windowMode: "floating" | "solid-docked";
  handsOff: boolean;
  gameActive: boolean;
  screenLocked: boolean;
  /** "Go where she works": lets her be sent to a spot on demand even when perching is off. */
  travel: boolean;
}

/**
 * Supported window-perching backends across KDE KWin, Hyprland IPC, Sway/wlroots binary IPC,
 * optional GNOME 47–50 Shell extension, and X11 / Windows / macOS Electron bounds.
 */
export type MultiCompositorPerchBackend =
  | PerchBackend
  | "hyprland-ipc"
  | "sway-wlroots"
  | "gnome-extension";

export function isWaylandCompositorBackend(
  backend: MultiCompositorPerchBackend,
): backend is "kwin-wayland" | "hyprland-ipc" | "sway-wlroots" | "gnome-extension" {
  return (
    backend === "kwin-wayland" ||
    backend === "hyprland-ipc" ||
    backend === "sway-wlroots" ||
    backend === "gnome-extension"
  );
}

/**
 * Maps a multi-compositor backend identifier into the shared renderer-facing `PerchBackend` enum
 * without breaking renderer/IPC schema compatibility.
 */
export function toSharedPerchBackend(backend: MultiCompositorPerchBackend): PerchBackend {
  if (backend === "electron-bounds" || backend === "unsupported") return backend;
  return "kwin-wayland";
}

/**
 * Resolves the active window-perching backend for the current OS / Wayland compositor.
 *
 * Exact 3-line `src/main/index.ts` wiring hook for `p5-integrator`:
 * 1. `import { WindowPerchController, resolvePerchBackend as resolveMultiCompositorPerchBackend, toSharedPerchBackend } from "./windowPerching.ts";`
 * 2. `const compositorBackend = resolveMultiCompositorPerchBackend({ env: process.env, platform: process.platform });` (use `toSharedPerchBackend(compositorBackend)` for `DEFAULT_PERCH_STATUS`).
 * 3. Pass `backend: compositorBackend, wayland: { appId: app.getName(), title: WINDOW_TITLE, env: process.env }, inputRegion: linuxInputRegion` into `new WindowPerchController({ ... })`.
 */
export function resolvePerchBackend(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): MultiCompositorPerchBackend {
  const platform = options?.platform ?? process.platform;
  if (platform !== "linux") return "electron-bounds";
  const detected = detectWaylandCompositor(options?.env ?? process.env, platform);
  if (detected.kind === "x11-ewmh") return "electron-bounds";
  if (
    detected.kind === "kwin-wayland" ||
    detected.kind === "hyprland-ipc" ||
    detected.kind === "sway-wlroots" ||
    detected.kind === "gnome-extension"
  ) {
    return detected.kind;
  }
  return "unsupported";
}

function compositorDisplayLabel(backend: MultiCompositorPerchBackend): string | null {
  switch (backend) {
    case "hyprland-ipc":
      return "Hyprland IPC";
    case "sway-wlroots":
      return "Sway/wlroots IPC";
    case "gnome-extension":
      return "GNOME Shell Extension";
    default:
      return null;
  }
}

export interface PerchBridgeLike {
  readonly running: boolean;
  readonly compositorKind?: WaylandCompositorBackendKind;
  readonly degradationMode?: WaylandDegradationMode;
  readonly usesVisualSetShape?: false;
  start(): Promise<boolean>;
  sendMove(x: number, y: number): void;
  sendRestore(x: number, y: number): void;
  sendPoll?(): void;
  /**
   * RB67: only on a bridge that keeps her corner inside the compositor when her window's size
   * changes (the KWin perch script). Tells it which corner to keep: top-right or bottom-right.
   */
  sendAnchor?(edge: StageAnchor): void;
  setCompanionLayer?(keepAbove: boolean, skipTaskbar: boolean): Promise<boolean>;
  stop(restoreTo?: { x: number; y: number } | null): Promise<void>;
}

type AnchoringBridge = PerchBridgeLike & { sendAnchor(edge: StageAnchor): void };

/** RB67: "this bridge anchors in the compositor" means it has `sendAnchor`. */
function anchorsInCompositor(bridge: PerchBridgeLike): bridge is AnchoringBridge {
  return typeof bridge.sendAnchor === "function";
}

/** A compositor's size for her window, within a pixel of a size asked for (scaling may round). */
function hasStageSize(rect: PerchRect, size: { width: number; height: number }): boolean {
  return Math.abs(rect.width - size.width) <= 1 && Math.abs(rect.height - size.height) <= 1;
}

export interface WindowPerchControllerOptions {
  /** Selects the native positioning backend for the current OS / compositor. */
  backend: MultiCompositorPerchBackend;
  /** True when `getLayout()` returns physical pixels rather than logical DIPs (e.g. Win32/X11). */
  sourceIsPhysicalPixels?: boolean;
  /** Optional platform override for deterministic unit tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Optional stage `BrowserWindow` getter passed to Electron's `screen.screenToDipRect` on `win32`. */
  getMainWindow?: () => BrowserWindow | null;
  /** Optional Win32 physical-to-DIP converter override (defaults to Electron `screen.screenToDipRect`). */
  screenToDipRect?: (window: BrowserWindow | null, physicalRect: PerchRect) => PerchRect;
  /** Companion appId/title/scriptDir used when `backend === "kwin-wayland"`. */
  kwin?: {
    appId: string;
    title: string;
    scriptDir: string;
    env?: NodeJS.ProcessEnv;
    /** Optional factory override for deterministic tests. */
    createBridge?: (onEvent: (event: KwinPerchEvent) => void) => PerchBridgeLike;
    /** Reinstalls the static corner helper when perching disables, preserving saved corner. */
    onRestoreCornerHelper?: (
      corner: { right: number; bottom: number } | null,
    ) => Promise<void> | void;
  };
  /** Multi-compositor Wayland options used for `hyprland-ipc`, `sway-wlroots`, and `gnome-extension`. */
  wayland?: {
    appId: string;
    title: string;
    env?: NodeJS.ProcessEnv;
    scriptDir?: string;
    registry?: WaylandCompositorBridgeRegistry;
    hyprlandSocketPath?: string;
    hyprlandEventSocketPath?: string;
    swaySocketPath?: string;
    gnomePollIntervalMs?: number;
    /** Optional factory override for deterministic multi-compositor tests. */
    createBridge?: (
      kind: WaylandCompositorBackendKind,
      onEvent: (event: KwinPerchEvent) => void,
    ) => PerchBridgeLike;
  };
  /**
   * Optional input-only Linux click-through controller (`usesVisualSetShape: false`).
   * Never calls `BrowserWindow.setShape()`.
   */
  inputRegion?: LinuxInputRegionController | null;
  /** Reads current desktop window layout (non-KWin backends). */
  getLayout(): Promise<DesktopLayout | null>;
  /** Reads connected monitor work areas (Electron `screen.getAllDisplays()`). */
  getDisplays(): readonly PerchDisplay[];
  /** Reads current cursor point in DIPs (Electron `screen.getCursorScreenPoint()`). */
  getCursorPoint(): PerchPoint | null;
  /** Reads Astra's current stage `BrowserWindow` bounds (DIPs). */
  getStageBounds(): PerchRect | null;
  /** Moves Astra's stage `BrowserWindow` without stealing focus (`electron-bounds` backend). */
  setStageBounds(rect: PerchRect): void;
  /** Main process PID so Astra's own windows are never perched on. */
  ownPid?: number;
  /** Additional app identifiers belonging to Astra herself. */
  ownApps?: readonly string[];
  /** Optional user skip list for private/excluded windows. */
  skipApps?: () => readonly string[];
  /** Optional unified `ExclusionPolicy` (kept strictly in RAM, never written to KWin scripts). */
  exclusionPolicy?: () => ExclusionPolicy | null;
  /** Optional engine geometry/dodge tuning overrides. */
  engineOptions?: WindowPerchEngineOptions;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  /** Called when temporary click-through during cursor dodge / titlebar hover changes. */
  onDodgeClickThroughChange?: (passThrough: boolean) => void;
  /** Called when Settings-facing perch status changes (never carries titles or app names). */
  onStatusChange?: (status: PerchStatus) => void;
  /** Called when stage-facing purely geometric perch telemetry changes. */
  onTelemetryChange?: (telemetry: PerchTelemetry) => void;
}

function isOwnWindow(
  win: { pid: number; app: string },
  ownPid: number,
  ownApps: readonly string[],
): boolean {
  if (ownPid > 0 && win.pid === ownPid) return true;
  const appLower = win.app.trim().toLowerCase();
  if (!appLower) return false;
  return ownApps.some((own) => appLower === own || appLower.endsWith(`.${own}`));
}

function sameRect(a: PerchRect | null, b: PerchRect | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function isValidPerchRect(rect: unknown): rect is PerchRect {
  if (!rect || typeof rect !== "object") return false;
  const r = rect as Record<string, unknown>;
  return (
    typeof r["x"] === "number" &&
    Number.isFinite(r["x"]) &&
    typeof r["y"] === "number" &&
    Number.isFinite(r["y"]) &&
    typeof r["width"] === "number" &&
    Number.isFinite(r["width"]) &&
    r["width"] > 0 &&
    typeof r["height"] === "number" &&
    Number.isFinite(r["height"]) &&
    r["height"] > 0
  );
}

function resolveDefaultElectronMainWindow(): BrowserWindow | null {
  try {
    const bwCtor = electron.BrowserWindow;
    if (!bwCtor || typeof bwCtor.getAllWindows !== "function") return null;
    return bwCtor.getAllWindows().find((win) => !win.isDestroyed()) ?? null;
  } catch {
    return null;
  }
}

/**
 * Converts a Win32/X11 window rect into Electron logical DIP coordinates.
 *
 * On `win32` with physical `GetWindowRect` pixels, uses Electron's `screen.screenToDipRect`
 * so mixed-DPI multi-monitor arrangements (e.g. 4K@150% + 1080p@100%) resolve accurate
 * per-monitor DIP origins and sizes instead of dividing global physical coordinates by one scale.
 * Falls back to `normalizeWindowRectToDip` on non-win32 platforms or when `screen.screenToDipRect`
 * is unavailable (e.g. unit tests without Electron).
 */
export function convertPhysicalWindowRectToDip(
  rawRect: PerchRect,
  options: {
    sourceIsPhysicalPixels?: boolean;
    dpiScale?: number;
    displays: readonly PerchDisplay[];
    platform?: NodeJS.Platform;
    getMainWindow?: () => BrowserWindow | null;
    screenToDipRect?: (window: BrowserWindow | null, physicalRect: PerchRect) => PerchRect;
  },
): { dipRect: PerchRect; scaleFactor: number; usedScreenToDipRect: boolean } {
  const roundedRaw: PerchRect = {
    x: Math.round(rawRect.x),
    y: Math.round(rawRect.y),
    width: Math.max(1, Math.round(rawRect.width)),
    height: Math.max(1, Math.round(rawRect.height)),
  };

  if (!options.sourceIsPhysicalPixels) {
    const dipRect = normalizeWindowRectToDip(roundedRaw, {
      sourceIsPhysicalPixels: false,
      dpiScale: options.dpiScale,
    });
    const scaleFactor =
      typeof options.dpiScale === "number" && Number.isFinite(options.dpiScale) && options.dpiScale > 0
        ? options.dpiScale
        : resolveDisplayForRect(options.displays, dipRect).scaleFactor;
    return { dipRect, scaleFactor, usedScreenToDipRect: false };
  }

  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    const converter =
      options.screenToDipRect ??
      (typeof electron.screen?.screenToDipRect === "function"
        ? (win: BrowserWindow | null, rect: PerchRect) => electron.screen.screenToDipRect(win, rect)
        : null);
    if (converter) {
      try {
        const mainWin = options.getMainWindow
          ? options.getMainWindow()
          : resolveDefaultElectronMainWindow();
        const converted = converter(mainWin, roundedRaw);
        if (isValidPerchRect(converted)) {
          const dipRect: PerchRect = {
            x: Math.round(converted.x),
            y: Math.round(converted.y),
            width: Math.max(1, Math.round(converted.width)),
            height: Math.max(1, Math.round(converted.height)),
          };
          const resolvedDisplay = resolveDisplayForRect(options.displays, dipRect);
          const scaleFactor =
            typeof options.dpiScale === "number" &&
            Number.isFinite(options.dpiScale) &&
            options.dpiScale > 0
              ? options.dpiScale
              : resolvedDisplay.scaleFactor;
          return { dipRect, scaleFactor, usedScreenToDipRect: true };
        }
      } catch {
        // Fall through to pure scalar normalization when Electron screen API is unavailable.
      }
    }
  }

  const inferredScale =
    typeof options.dpiScale === "number" && Number.isFinite(options.dpiScale) && options.dpiScale > 0
      ? options.dpiScale
      : resolveDisplayForRect(options.displays, roundedRaw).scaleFactor;
  const dipRect = normalizeWindowRectToDip(roundedRaw, {
    sourceIsPhysicalPixels: true,
    dpiScale: inferredScale,
  });
  return { dipRect, scaleFactor: inferredScale, usedScreenToDipRect: false };
}

/**
 * Main-process coordinator for **Window Perching** across KDE Plasma 6 Wayland
 * (`KwinPerchBridge`) and X11 / Windows / macOS (`BrowserWindow.setBounds`).
 *
 * Invariants:
 * - Default-Off: zero polling, zero timers, zero KWin perch hooks while disabled.
 * - Zero focus theft: never activates or focuses Astra's window when moving or dodging.
 * - Privacy: filters private/excluded windows in KWin AND in RAM via `isPrivate` +
 *   `ExclusionPolicy`; never sends titles, app names, PIDs, or IDs to the renderer.
 * - Clean restoration: saves Astra's pre-perch position and restores it on pause/disable.
 * - Shares fresh in-RAM `DesktopLayout` and real Wayland stage bounds with `ActiveWindowDirectionTracker`.
 */
export class WindowPerchController {
  private readonly options: WindowPerchControllerOptions;
  private readonly ownPid: number;
  private readonly ownApps: readonly string[];
  private readonly engine: WindowPerchEngine;
  private readonly now: () => number;

  private gate: PerchGateState = {
    enabled: false,
    windowVisible: true,
    windowMode: "floating",
    handsOff: false,
    gameActive: false,
    screenLocked: false,
    travel: false,
  };
  private compositorBackend: MultiCompositorPerchBackend;
  private backend: PerchBackend;
  private degradationMode: WaylandDegradationMode | null = null;
  private disposed = false;

  private kwinBridge: PerchBridgeLike | null = null;
  private kwinStarting: Promise<boolean> | null = null;
  private kwinStopping: Promise<void> | null = null;
  private kwinDisplays: PerchDisplay[] = [];
  private kwinDesktopSize: { width: number; height: number } = { width: 1920, height: 1080 };
  private kwinCursor: PerchPoint | null = null;
  private kwinCursorAtMs = 0;
  private kwinCursorRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private kwinCompanionRect: PerchRect | null = null;
  private kwinUserDragging = false;

  private savedStageRect: PerchRect | null = null;
  private activeTarget: PerchTargetWindow | null = null;
  private activeWindowFullScreen = false;
  private activeWindowPrivate = false;
  private lastAppliedRect: PerchRect | null = null;
  private lastStageSize: { width: number; height: number } | null = null;
  /** RB45: the edge of her window her body is drawn at, as her last resize said. */
  private stageAnchor: StageAnchor = "bottom";
  /** RB67: the corner last sent to an anchoring bridge; null when each bridge session starts. */
  private sentAnchorEdge: StageAnchor | null = null;
  /** RB67: the size her window was resized to on an anchoring bridge, until KWin reports it. */
  private awaitedStageSize: { width: number; height: number } | null = null;
  private awaitedStageDeadlineMs = 0;
  private stageReportTimer: ReturnType<typeof setTimeout> | null = null;
  /** RB67: KWin's report already put her at her new size; the next step must not re-anchor her. */
  private stageAnchoredByCompositor = false;
  private lastStepAtMs = 0;
  private lastCarryAtMs = -Infinity;

  // Shared in-RAM layout cache for ActiveWindowDirectionTracker (Hologram Mode).
  private cachedLayout: DesktopLayout | null = null;
  private cachedLayoutAtMs = -Infinity;

  private animTimer: ReturnType<typeof setInterval> | null = null;
  private animTimerMs = ANIMATION_INTERVAL_MS;
  private cursorTimer: ReturnType<typeof setInterval> | null = null;
  private layoutTimer: ReturnType<typeof setTimeout> | null = null;
  private layoutInFlight: Promise<void> | null = null;

  // On-demand visit (see `visit()`): the rect she is sent to, or null.
  private visitRect: PerchRect | null = null;
  private visitArrivedNotified = false;
  /** True from the first visit until she is back at rest; keeps the 16 ms cadence for the way home. */
  private visitMotion = false;
  /** Travel-only mode (perching off): she is flying home and the session ends when she lands. */
  private visitHoming = false;
  /** Bumped when a travel session starts, so a stale teardown never wipes a newer session. */
  private travelSession = 0;
  private readonly visitSettledListeners = new Set<(stageRect: PerchRect) => void>();
  /** RB46: a visit has ended and she has not settled since; told once to `onReturnSettled`. */
  private returnPending = false;
  private readonly returnSettledListeners = new Set<() => void>();

  private dodgePassThrough = false;
  private monitorHops = 0;
  private windowSwitches = 0;
  private carryUpdates = 0;
  private dodgeCount = 0;

  private status: PerchStatus;
  private telemetry: PerchTelemetry;
  private lastStatusKey = "";
  private lastTelemetryKey = "";

  constructor(options: WindowPerchControllerOptions) {
    this.options = options;
    this.compositorBackend = options.backend;
    this.backend = toSharedPerchBackend(options.backend);
    this.ownPid = options.ownPid ?? process.pid;
    this.ownApps = (options.ownApps ?? DEFAULT_OWN_APPS).map((a) => a.toLowerCase());
    this.engine = new WindowPerchEngine(options.engineOptions);
    this.now = options.now ?? (() => Date.now());
    this.status = {
      enabled: false,
      state: "off",
      backend: this.backend,
      pauseReason: null,
      anchor: "parked",
      detail: DEFAULT_PERCH_OFF_DETAIL,
    };
    this.telemetry = {
      ...DEFAULT_PERCH_TELEMETRY,
      backend: this.backend,
    };
  }

  getStatus(): PerchStatus {
    return { ...this.status };
  }

  /** Returns the active multi-compositor backend kind (`kwin-wayland`, `hyprland-ipc`, `sway-wlroots`, `gnome-extension`, `electron-bounds`, or `unsupported`). */
  getCompositorBackend(): MultiCompositorPerchBackend {
    return this.compositorBackend;
  }

  /** Returns runtime Wayland degradation mode (e.g. `"portal-only"` when the optional GNOME extension is absent). */
  getDegradationMode(): WaylandDegradationMode | null {
    return this.degradationMode;
  }

  private isWaylandBridgeBackend(): boolean {
    return isWaylandCompositorBackend(this.compositorBackend);
  }

  getTelemetry(): PerchTelemetry {
    return {
      ...this.telemetry,
      stageRect: this.telemetry.stageRect ? { ...this.telemetry.stageRect } : null,
      targetRect: this.telemetry.targetRect ? { ...this.telemetry.targetRect } : null,
      activeWindowRect: this.telemetry.activeWindowRect
        ? { ...this.telemetry.activeWindowRect }
        : null,
      velocity: { ...this.telemetry.velocity },
    };
  }

  /**
   * Returns Astra's real live stage bounds (including compositor-reported coordinates on
   * Wayland where Electron's `BrowserWindow.getBounds()` reports `{ x: 0, y: 0 }`).
   */
  getLiveStageBounds(): PerchRect | null {
    if (this.isWaylandBridgeBackend()) {
      if (this.lastAppliedRect) return { ...this.lastAppliedRect };
      if (this.kwinCompanionRect) return { ...this.kwinCompanionRect };
    }
    const fallback = this.options.getStageBounds();
    return fallback ? { ...fallback } : null;
  }

  /**
   * Shares the freshest in-RAM desktop layout with `ActiveWindowDirectionTracker`
   * while perching is active, avoiding duplicate KWin/OS queries. Returns `null`
   * when perching is off or the snapshot is stale.
   */
  getCachedLayout(maxAgeMs = 2000): DesktopLayout | null {
    if (!this.gate.enabled || this.disposed || !this.cachedLayout) return null;
    if (this.now() - this.cachedLayoutAtMs > maxAgeMs) return null;
    return this.cachedLayout;
  }

  /** Updates the remembered resting position (e.g. after "Reset window to primary monitor"). */
  noteSavedPosition(rect: PerchRect | null): void {
    this.savedStageRect = rect ? { ...rect } : null;
  }

  /**
   * Notifies the controller that Astra's stage window layout size changed (e.g. compact 280x430
   * <-> expanded 440x820 <-> log 760x820) so bottom-right character anchoring updates immediately
   * without waiting for a delayed compositor event or spring bounce. `anchor` is the edge her body
   * is drawn at (RB45): "top" while her balloon opens below her at a visit, else "bottom".
   * RB67: on a bridge that anchors in the compositor (KWin), the compositor keeps her corner, so
   * nothing steps until it reports the new size (see `beforeStageResize`).
   */
  notifyStageSize(size: { width: number; height: number }, anchor: StageAnchor = "bottom"): void {
    if (this.disposed) return;
    this.stageAnchor = anchor;
    const width = Math.max(120, Math.round(size.width));
    const height = Math.max(160, Math.round(size.height));
    if (this.anchoringBridge()) {
      // RB67: the new size lands a frame or more from now, and KWin keeps her corner when it does.
      // A move sent now would land first, at the old size: wait for KWin to say where she is.
      this.awaitStageReport({ width, height });
    } else if (this.kwinCompanionRect) {
      this.kwinCompanionRect = { ...this.kwinCompanionRect, width, height };
    }
    if (this.isActive()) {
      this.stepNow(this.now());
    }
  }

  /**
   * RB67: called just before her window is resized. On a bridge that keeps her corner inside the
   * compositor, tells it which corner to keep ("top": top-right, "bottom": bottom-right), so KWin
   * re-places her in the same tick the new size lands. Sent once per change of corner.
   */
  beforeStageResize(anchor: StageAnchor): void {
    if (this.disposed) return;
    const bridge = this.anchoringBridge();
    if (!bridge) return;
    const edge: StageAnchor = anchor === "top" ? "top" : "bottom";
    if (edge === this.sentAnchorEdge) return;
    bridge.sendAnchor(edge);
    this.sentAnchorEdge = edge;
  }

  /** RB67: the running bridge when it keeps her corner inside the compositor, else null. */
  private anchoringBridge(): AnchoringBridge | null {
    const bridge = this.kwinBridge;
    return bridge?.running === true && anchorsInCompositor(bridge) ? bridge : null;
  }

  /**
   * RB67: steps nothing until KWin reports her at `size`, or until the deadline. Every wait has
   * this timer, and the timer always ends it.
   */
  private awaitStageReport(size: { width: number; height: number }): void {
    this.awaitedStageSize = { ...size };
    this.awaitedStageDeadlineMs = this.now() + STAGE_REPORT_TIMEOUT_MS;
    if (this.stageReportTimer !== null) clearTimeout(this.stageReportTimer);
    this.stageReportTimer = setTimeout(() => {
      this.stageReportTimer = null;
      // The timer is the deadline, whatever her clock reads: Node can run it when `Date.now()` has
      // moved a millisecond less, and a wait left behind it would have nothing to end it.
      this.giveUpStageReport(this.now());
      this.stepNow(this.now());
    }, STAGE_REPORT_TIMEOUT_MS);
    this.stageReportTimer.unref();
  }

  /** RB67: no report in time: re-anchor and move her as any bridge would, from one frame back. */
  private giveUpStageReport(nowMs: number): void {
    if (this.awaitedStageSize === null) return;
    this.abandonStageReportWait();
    this.lastStepAtMs = Math.max(this.lastStepAtMs, nowMs - VISIT_ANIMATION_INTERVAL_MS);
  }

  private endStageReportWait(): void {
    this.awaitedStageSize = null;
    if (this.stageReportTimer !== null) {
      clearTimeout(this.stageReportTimer);
      this.stageReportTimer = null;
    }
  }

  /**
   * RB67: stops waiting without KWin's report and takes the size as asked for, as on a bridge
   * that cannot anchor: the next step re-anchors her and moves her, so she can never be stuck.
   */
  private abandonStageReportWait(): void {
    const awaited = this.awaitedStageSize;
    if (!awaited) return;
    this.endStageReportWait();
    if (this.kwinCompanionRect) {
      this.kwinCompanionRect = { ...this.kwinCompanionRect, ...awaited };
    }
  }

  /** True while perching is on or she is out on a visit (including the flight home). */
  private isActive(): boolean {
    return this.gate.enabled || this.visitRect !== null || this.visitHoming;
  }

  private clearVisit(): void {
    this.visitRect = null;
    this.visitHoming = false;
    this.visitMotion = false;
    this.visitArrivedNotified = false;
    this.returnPending = false;
  }

  private currentPauseReason(extra?: {
    activeWindowFullScreen: boolean;
    activeWindowPrivate: boolean;
  }): PerchPauseReason {
    return resolvePerchPauseReason({
      ...this.gate,
      // Travel-only mode runs with perching off but is held to the same safety gates.
      enabled: true,
      userDragging: this.kwinUserDragging,
      activeWindowFullScreen: extra?.activeWindowFullScreen ?? false,
      activeWindowPrivate: extra?.activeWindowPrivate ?? false,
    });
  }

  /**
   * True when she can be sent somewhere on demand: "go where she works" is on, no safety pause
   * is active, and the backend can actually move her window.
   */
  canTravel(): boolean {
    if (this.disposed || !this.gate.travel) return false;
    if (this.backend === "unsupported") return false;
    if (this.degradationMode === "portal-only" || this.degradationMode === "unsupported") {
      return false;
    }
    return this.currentPauseReason() === null;
  }

  /**
   * The displays a visit is clamped into: the compositor's own list on Wayland bridges (its work
   * areas know the panels), else Electron's. Work presence places her with the same list.
   */
  placementDisplays(): readonly PerchDisplay[] {
    return this.currentDisplays();
  }

  /** True while she is flying to, or standing at, an on-demand visit spot. */
  isVisiting(): boolean {
    return this.visitRect !== null;
  }

  /**
   * True while this controller moves her window: perching is on, or a visit or travel-only trip
   * is under way (including the flight home). False at rest with perching off.
   */
  isMovingStage(): boolean {
    return !this.disposed && this.isActive();
  }

  /**
   * Sends her to `stageRect` (stage window rect in logical DIPs, clamped into the work area) and
   * keeps her there until `endVisit()`. Works with perching off. A second call retargets without
   * going home in between. Returns false when she cannot travel right now.
   */
  visit(stageRect: PerchRect): boolean {
    if (!isValidPerchRect(stageRect) || !this.canTravel()) return false;
    const wasActive = this.isActive();
    this.visitRect = { ...stageRect };
    this.visitArrivedNotified = false;
    this.visitMotion = true;
    this.visitHoming = false;
    this.returnPending = false;
    if (!wasActive) this.beginTravelSession();
    this.refreshStepClockIfIdle();
    if (this.isWaylandBridgeBackend()) {
      void this.ensureKwinBridgeStarted();
      // The bridge's start step restarts the flight once she can actually be moved.
      if (!this.kwinBridge?.running) return true;
    }
    this.ensureAnimTimer();
    return true;
  }

  /** Ends the visit; she returns to the active window (perching on) or to her saved spot. */
  endVisit(): void {
    if (this.visitRect === null) return;
    this.visitRect = null;
    this.visitArrivedNotified = false;
    if (this.awaitsCompositorReport()) {
      // The compositor never said where she is, so she never left: end the trip where she stands.
      void this.deactivateAndRestore({ moveHome: false });
      return;
    }
    this.returnPending = true;
    if (!this.gate.enabled) this.visitHoming = true;
    this.refreshStepClockIfIdle();
    this.ensureAnimTimer();
  }

  /** After a rest nothing has stepped: start the clock one frame back so the first frame is small. */
  private refreshStepClockIfIdle(): void {
    if (this.animTimer === null) {
      this.lastStepAtMs = this.now() - VISIT_ANIMATION_INTERVAL_MS;
    }
  }

  /**
   * Calls `listener` with the rect she actually settled at (clamped, at her live stage size) each
   * time she reaches a visit target (within 1.5 px), once per target. Returns an unsubscribe
   * function.
   */
  onVisitSettled(listener: (stageRect: PerchRect) => void): () => void {
    this.visitSettledListeners.add(listener);
    return () => {
      this.visitSettledListeners.delete(listener);
    };
  }

  /**
   * RB46: calls `listener` once per ended visit (`endVisit()`, or the user dragging her off it),
   * on the first settled step after that while no visit is set: home in travel-only mode, back on
   * her perch with perching on. A new visit before then calls it off. RB53: travel-only on a
   * Wayland bridge, it is called once the session's teardown has completed instead. Returns an
   * unsubscribe function.
   */
  onReturnSettled(listener: () => void): () => void {
    this.returnSettledListeners.add(listener);
    return () => {
      this.returnSettledListeners.delete(listener);
    };
  }

  /** Travel-only start: remember home and seed the spring where she stands, with no polling. */
  private beginTravelSession(): void {
    this.travelSession += 1;
    if (this.isWaylandBridgeBackend()) {
      // She may have been moved while no events reached us: the session's first companion event
      // sets home and seeds the spring.
      this.kwinCompanionRect = null;
      this.savedStageRect = null;
      this.lastAppliedRect = null;
    }
    this.captureSavedPositionIfNeeded();
    this.engine.reset();
    // Travel-only on a Wayland bridge: Electron's bounds say (0, 0), so she stays put until the
    // compositor reports her real spot (the first companion event seeds the spring).
    if (this.awaitsCompositorReport()) {
      this.lastStepAtMs = this.now();
      return;
    }
    const seed = this.currentStageBounds();
    if (seed) this.engine.seedPosition(seed);
    this.lastAppliedRect = seed ? { ...seed } : null;
    this.lastStepAtMs = this.now();
  }

  /** True while a travel-only Wayland visit has no compositor-reported position to move from. */
  private awaitsCompositorReport(): boolean {
    return (
      !this.gate.enabled &&
      this.isWaylandBridgeBackend() &&
      this.kwinCompanionRect === null &&
      this.lastAppliedRect === null
    );
  }

  /** Perching is off but a visit is under way: apply the pause gates, or keep flying. */
  private syncTravelOnlyGate(): void {
    const pause = this.currentPauseReason();
    if (pause !== null) {
      this.handleGlobalPause(pause);
      return;
    }
    if (!this.gate.travel) this.endVisit();
    else this.stepNow(this.now());
  }

  /** Updates runtime safety gates and starts, pauses, resumes, or stops perching cleanly. */
  syncGate(patch: Partial<PerchGateState>): void {
    if (this.disposed) return;
    const prevEnabled = this.gate.enabled;
    this.gate = { ...this.gate, ...patch };

    if (!this.gate.enabled) {
      if (!prevEnabled && this.isActive()) {
        this.syncTravelOnlyGate();
        return;
      }
      if (prevEnabled || this.kwinBridge || this.animTimer || this.cursorTimer || this.layoutTimer) {
        void this.deactivateAndRestore();
      } else {
        this.emitState("off", null, "parked", null, null, null, 1, false, 0, 0, null, -14);
      }
      return;
    }

    if (this.backend === "unsupported") {
      this.stopTimers();
      this.setDodgePassThrough(false);
      this.emitState("unsupported", null, "parked", null, null, null, 1, false, 0, 0, null, -14);
      return;
    }

    if (!prevEnabled) {
      this.visitHoming = false;
      this.captureSavedPositionIfNeeded();
      this.engine.reset();
      const seed = this.currentStageBounds();
      if (seed) this.engine.seedPosition(seed);
      this.lastAppliedRect = seed ? { ...seed } : null;
      this.lastStepAtMs = this.now();
    }

    const globalPause = resolvePerchPauseReason({
      ...this.gate,
      userDragging: this.kwinUserDragging,
      activeWindowFullScreen: false,
      activeWindowPrivate: false,
    });

    if (globalPause !== null) {
      this.handleGlobalPause(globalPause);
      return;
    }

    // Active & unpaused: start native backend if not already running.
    if (this.isWaylandBridgeBackend()) {
      void this.ensureKwinBridgeStarted();
    } else {
      this.startPollingTimers();
      void this.pollLayoutOnce();
    }
    this.stepNow(this.now());
  }

  /** Handles an incoming Wayland compositor event (KWin, Hyprland, Sway, or GNOME extension). */
  handleCompositorEvent(event: KwinPerchEvent): void {
    this.handleKwinEvent(event);
  }

  /** Handles an incoming KWin Wayland compositor event (exposed for deterministic tests). */
  handleKwinEvent(event: KwinPerchEvent): void {
    if (this.disposed || !this.isActive()) return;

    if (event.companionRect) {
      this.kwinCompanionRect = { ...event.companionRect };
      if (!this.savedStageRect) {
        this.savedStageRect = { ...event.companionRect };
        this.engine.seedPosition(event.companionRect);
        // The flight starts one frame in, not as one long leap over the time spent waiting.
        if (!this.gate.enabled && this.visitRect !== null) {
          this.lastStepAtMs = this.now() - VISIT_ANIMATION_INTERVAL_MS;
        }
      }
      if (!this.lastAppliedRect || event.type === "companion") {
        this.lastAppliedRect = { ...event.companionRect };
      }
      if (this.awaitedStageSize && hasStageSize(event.companionRect, this.awaitedStageSize)) {
        // RB67: her new size has landed and KWin kept her corner: go on from exactly there.
        this.endStageReportWait();
        this.lastAppliedRect = { ...event.companionRect };
        this.engine.seedPosition(event.companionRect);
        this.stageAnchoredByCompositor = true;
        // The wait held her still: the next step is at most one frame, not a leap over the wait.
        this.lastStepAtMs = Math.max(this.lastStepAtMs, this.now() - VISIT_ANIMATION_INTERVAL_MS);
      }
    }

    if (event.cursor) {
      this.kwinCursor = { ...event.cursor };
      this.kwinCursorAtMs = this.now();
    }
    if (Array.isArray(event.displays) && event.displays.length > 0) {
      this.kwinDisplays = event.displays.map((d) => ({
        id: d.id,
        workArea: { ...d.workArea },
        ...(d.bounds ? { bounds: { ...d.bounds } } : {}),
        scaleFactor: d.scaleFactor > 0 ? d.scaleFactor : 1,
        primary: d.primary === true,
      }));
    }
    if (event.desktopSize && event.desktopSize.width > 0 && event.desktopSize.height > 0) {
      this.kwinDesktopSize = { ...event.desktopSize };
    }

    const wasDragging = this.kwinUserDragging;
    this.kwinUserDragging = event.userDragging === true;
    if (!wasDragging && this.kwinUserDragging && this.visitRect !== null) {
      // The user took hold of her: the visit is over and the drop becomes her spot.
      this.visitRect = null;
      this.visitArrivedNotified = false;
      this.returnPending = true;
      if (!this.gate.enabled) this.visitHoming = true;
    }
    if (event.type === "user-drag-end" && event.companionRect) {
      this.savedStageRect = { ...event.companionRect };
      this.lastAppliedRect = { ...event.companionRect };
      this.engine.seedPosition(event.companionRect);
    } else if (wasDragging && !this.kwinUserDragging && event.companionRect) {
      this.lastAppliedRect = { ...event.companionRect };
      this.engine.seedPosition(event.companionRect);
    }

    // Travel-only mode never looks at what is on screen.
    if (this.gate.enabled && event.type !== "cursor" && event.active !== undefined) {
      const globalPause = resolvePerchPauseReason({
        ...this.gate,
        userDragging: false,
        activeWindowFullScreen: false,
        activeWindowPrivate: false,
      });
      if (globalPause === null) {
        this.ingestKwinActiveWindow(event.active);
      }
    }

    this.stepNow(this.now());
  }

  /** Runs one non-KWin desktop layout poll; exposed for deterministic unit tests. */
  async pollLayoutOnce(): Promise<void> {
    if (this.disposed || !this.gate.enabled || this.backend !== "electron-bounds") return;
    if (this.layoutInFlight) {
      await this.layoutInFlight;
      return;
    }
    const globalPause = resolvePerchPauseReason({
      ...this.gate,
      userDragging: false,
      activeWindowFullScreen: false,
      activeWindowPrivate: false,
    });
    if (globalPause !== null) return;

    const run = (async () => {
      const layout = await this.options.getLayout().catch(() => null);
      if (this.disposed || !this.gate.enabled || !layout) return;
      this.cachedLayout = layout;
      this.cachedLayoutAtMs = this.now();
      this.ingestLayoutWindows(layout.windows);
      this.stepNow(this.now());
    })();
    this.layoutInFlight = run;
    try {
      await run;
    } finally {
      if (this.layoutInFlight === run) {
        this.layoutInFlight = null;
      }
    }
  }

  /** Advances spring motion & applies compositor moves; exposed for deterministic unit tests. */
  stepNow(nowMs = this.now()): PerchTelemetry {
    if (this.disposed || !this.isActive() || this.backend === "unsupported") {
      return this.getTelemetry();
    }

    const pauseReason = this.currentPauseReason({
      activeWindowFullScreen: this.activeWindowFullScreen,
      activeWindowPrivate: this.activeWindowPrivate,
    });

    // Never move her before the compositor has said where she is, and never tick while waiting:
    // its first companion event steps her again.
    if (this.awaitsCompositorReport()) {
      this.stopAnimTimer();
      return this.getTelemetry();
    }

    // RB67: her resize has not landed yet, and KWin will place her when it does. Nothing steps or
    // moves until it reports; the report steps her again, or the deadline's timer does.
    if (this.awaitedStageSize !== null) {
      if (nowMs < this.awaitedStageDeadlineMs) {
        this.stopAnimTimer();
        return this.getTelemetry();
      }
      // A step after the deadline, before its timer has run: give up now.
      this.giveUpStageReport(nowMs);
    }

    const displays = this.currentDisplays();
    const stageBounds = this.currentStageBounds();
    const stageSize = stageBounds
      ? { width: stageBounds.width, height: stageBounds.height }
      : { width: 280, height: 430 };

    // While user is dragging Astra herself or her window is hidden, never move her window.
    if (pauseReason === "user-dragging" || pauseReason === "hidden" || pauseReason === "solid-docked") {
      this.stopAnimTimer();
      this.setDodgePassThrough(false);
      this.emitState(
        "paused",
        pauseReason,
        "parked",
        stageBounds,
        null,
        null,
        displays[0]?.scaleFactor ?? 1,
        false,
        0,
        0,
        null,
        this.telemetry.facingYawDeg,
      );
      return this.getTelemetry();
    }

    // A zero-length step would snap the spring to its target; never let that cut a flight short.
    if (this.visitMotion && this.lastStepAtMs > 0 && nowMs <= this.lastStepAtMs) {
      this.ensureAnimTimer();
      return this.getTelemetry();
    }
    const dtSec =
      this.lastStepAtMs > 0 ? Math.max(0, Math.min(0.25, (nowMs - this.lastStepAtMs) / 1000)) : 0;
    this.lastStepAtMs = nowMs;

    const visit =
      pauseReason === null && this.visitRect
        ? { stageRect: this.visitRect, anchor: this.stageAnchor }
        : null;
    const cursor = visit || !this.gate.enabled ? null : this.currentCursorPoint();
    const shouldPark = pauseReason !== null || (this.activeTarget === null && visit === null);

    // When Astra's stage window itself resizes (e.g. speech balloon/log opens or closes),
    // re-anchor immediately to preserve the bottom-right character's perch on the title bar
    // without visible jump or bounce.
    const stageSizeChanged =
      this.lastStageSize !== null &&
      (this.lastStageSize.width !== stageSize.width ||
        this.lastStageSize.height !== stageSize.height);
    this.lastStageSize = { width: stageSize.width, height: stageSize.height };
    const anchoredByCompositor = this.stageAnchoredByCompositor;
    this.stageAnchoredByCompositor = false;
    if (stageSizeChanged && this.visitMotion && this.lastAppliedRect) {
      // Mid-trip the target is the destination: keep her where she is and let the spring go on.
      // RB67: after KWin's report she is already seeded where KWin kept her corner.
      if (!anchoredByCompositor) {
        const corner = this.stageAnchor === "top" ? "top-right" : "bottom-right";
        const here = this.reanchoredAt(this.lastAppliedRect, stageSize, displays, corner);
        this.engine.seedPosition(here);
      }
    } else if (stageSizeChanged) {
      const snapped = this.engine.computeTarget({
        displays,
        stageSize,
        activeWindow: shouldPark ? null : this.activeTarget,
        cursor: shouldPark ? null : cursor,
        savedRect: this.savedStageRect,
        park: shouldPark,
        nowMs,
        visit,
      });
      this.engine.seedPosition(snapped.targetRect, snapped.display.id);
    }

    const result = this.engine.step({
      displays,
      stageSize,
      activeWindow: shouldPark ? null : this.activeTarget,
      cursor: shouldPark ? null : cursor,
      savedRect: this.savedStageRect,
      park: shouldPark,
      nowMs,
      dtSec,
      visit,
    });

    if (result.monitorHopped && !shouldPark) this.monitorHops += 1;
    if (result.windowSwitched && !shouldPark) this.windowSwitches += 1;
    if (result.carried && !shouldPark) {
      this.carryUpdates += 1;
      this.lastCarryAtMs = nowMs;
    }
    if (result.dodgeStarted && !shouldPark) this.dodgeCount += 1;

    this.applyStageRect(result.rect, shouldPark);

    // Temporarily let clicks pass through while dodging or when cursor hovers over titlebar controls.
    const wantPassThrough = !shouldPark && (result.dodging || result.cursorNearControls);
    this.setDodgePassThrough(wantPassThrough);

    if (!result.settled) {
      this.ensureAnimTimer();
    } else {
      this.stopAnimTimer();
      if (this.visitRect === null) this.visitMotion = false;
    }

    // While dodging on a Wayland compositor bridge that supports cursor polling, schedule one trailing
    // cursor check so a rapid mouse flick never leaves Astra stuck dodging.
    if (this.isWaylandBridgeBackend() && !shouldPark && result.dodging) {
      this.ensureKwinCursorRefreshTimer();
    } else {
      this.stopKwinCursorRefreshTimer();
    }

    const state: PerchState =
      pauseReason !== null
        ? "paused"
        : shouldPark
          ? "idle"
          : result.dodging
            ? "dodging"
            : "perched";

    this.emitState(
      state,
      pauseReason,
      result.anchor,
      result.rect,
      result.targetRect,
      shouldPark || !this.activeTarget ? null : { ...this.activeTarget.rect },
      result.scaleFactor,
      result.dodging,
      result.dodgeOffsetPx,
      result.dodgeDirection,
      result.cursorDistancePx,
      result.facingYawDeg,
      result.displayId,
      result.velocity,
    );

    const landed = result.settled && this.visitRect === null;
    if (landed && this.visitHoming && this.isWaylandBridgeBackend()) {
      // RB53: travel-only on a Wayland bridge, her return is told once the teardown is done.
      void this.endTravelThenTellReturn();
    } else {
      // RB46: the first settle after a visit ended is her return, told before the session ends.
      if (landed) this.notifyReturnSettled();
      if (this.visitHoming && result.settled && this.visitRect === null) {
        // Travel-only: she is home, so give back the bridge and every timer.
        void this.deactivateAndRestore();
      }
    }
    this.notifyVisitArrival(visit !== null, result.rect, result.targetRect);
    return this.getTelemetry();
  }

  /**
   * RB53: travel-only on a Wayland bridge, she is home: the session ends, and only then is her
   * return told. The teardown sends the restore move, stops the perch script, and on KWin
   * reinstalls the static corner helper; a grow the renderer makes at `home` before the helper is
   * back would keep her window's top-left and flash her down and right. Not told when a new visit
   * or session started meanwhile; main's return cap covers a teardown that never completes.
   */
  private async endTravelThenTellReturn(): Promise<void> {
    // The teardown's clearVisit() resets it.
    const pending = this.returnPending;
    this.returnPending = false;
    const session = this.travelSession;
    await this.deactivateAndRestore();
    if (!pending || this.disposed) return;
    if (session !== this.travelSession || this.visitRect !== null) return;
    this.tellReturnSettled();
  }

  private notifyReturnSettled(): void {
    if (!this.returnPending) return;
    this.returnPending = false;
    this.tellReturnSettled();
  }

  private tellReturnSettled(): void {
    for (const listener of [...this.returnSettledListeners]) {
      try {
        listener();
      } catch {
        // A faulty listener must never stall her animation loop.
      }
    }
  }

  private notifyVisitArrival(visiting: boolean, rect: PerchRect, targetRect: PerchRect): void {
    if (!visiting || this.visitArrivedNotified) return;
    if (Math.hypot(rect.x - targetRect.x, rect.y - targetRect.y) > VISIT_ARRIVED_PX) return;
    this.visitArrivedNotified = true;
    for (const listener of [...this.visitSettledListeners]) {
      try {
        listener({ ...targetRect });
      } catch {
        // A faulty listener must never stall her animation loop.
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.gate.enabled = false;
    this.stopTimers();
    this.endStageReportWait();
    this.setDodgePassThrough(false);
    if (this.kwinStarting) {
      await this.kwinStarting.catch(() => undefined);
    }
    if (this.kwinStopping) {
      await this.kwinStopping.catch(() => undefined);
    }
    const bridge = this.kwinBridge;
    this.kwinBridge = null;
    if (bridge) {
      await bridge.stop(null).catch(() => undefined);
    }
    this.cachedLayout = null;
    this.activeTarget = null;
  }

  /**
   * Her rect at a new window size with one corner of the old rect kept fixed, clamped into the
   * work area of the display she is on. Her body is drawn in the window's bottom-right, or in its
   * top-right while her balloon opens below her (RB45).
   */
  private reanchoredAt(
    from: PerchRect,
    size: { width: number; height: number },
    displays: readonly PerchDisplay[],
    corner: "bottom-right" | "top-right",
  ): PerchRect {
    const wa = resolveDisplayForRect(displays, from).workArea;
    const width = Math.min(wa.width, size.width);
    const height = Math.min(wa.height, size.height);
    const rawX = from.x + from.width - width;
    const rawY = corner === "bottom-right" ? from.y + from.height - height : from.y;
    return {
      x: Math.min(Math.max(rawX, wa.x), wa.x + wa.width - width),
      y: Math.min(Math.max(rawY, wa.y), wa.y + wa.height - height),
      width,
      height,
    };
  }

  private captureSavedPositionIfNeeded(): void {
    if (this.savedStageRect) return;
    const current = this.currentStageBounds();
    if (current && current.width > 0 && current.height > 0) {
      // On Wayland, BrowserWindow.getBounds() often reports (0, 0) before the compositor reports geometry.
      if (this.isWaylandBridgeBackend() && !this.kwinCompanionRect) return;
      this.savedStageRect = { ...current };
    }
  }

  private currentDisplays(): readonly PerchDisplay[] {
    if (this.isWaylandBridgeBackend() && this.kwinDisplays.length > 0) {
      return this.kwinDisplays;
    }
    const electronDisplays = this.options.getDisplays();
    if (electronDisplays.length > 0) return electronDisplays;
    return [
      {
        id: "primary",
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
        scaleFactor: 1,
        primary: true,
      },
    ];
  }

  private currentStageBounds(): PerchRect | null {
    if (this.isWaylandBridgeBackend()) {
      if (this.kwinCompanionRect) return { ...this.kwinCompanionRect };
      if (this.lastAppliedRect) return { ...this.lastAppliedRect };
    }
    const b = this.options.getStageBounds();
    return b ? { ...b } : null;
  }

  private currentCursorPoint(): PerchPoint | null {
    if (this.compositorBackend === "kwin-wayland") {
      return this.kwinCursor ? { ...this.kwinCursor } : null;
    }
    if (this.isWaylandBridgeBackend()) {
      return this.kwinCursor ? { ...this.kwinCursor } : this.options.getCursorPoint();
    }
    return this.options.getCursorPoint();
  }

  private isWindowPrivateOrExcluded(win: { app: string; title: string; privateInKwin?: boolean }): boolean {
    if (win.privateInKwin) return true;
    const skip = this.options.skipApps?.() ?? [];
    const policy = this.options.exclusionPolicy?.() ?? null;
    return (
      isPrivate({ app: win.app, title: win.title }, skip) ||
      policy?.isExcluded({ app: win.app, title: win.title }) === true
    );
  }

  private ingestKwinActiveWindow(win: KwinPerchActiveWindow | null): void {
    // Update shared in-RAM layout cache for ActiveWindowDirectionTracker (zero private title leaks).
    const windows: WindowDetail[] = [];
    if (this.kwinCompanionRect) {
      windows.push({
        id: "astra-companion",
        title: this.options.wayland?.title ?? this.options.kwin?.title ?? "Astra Navi Desktop",
        app: this.options.wayland?.appId ?? this.options.kwin?.appId ?? "astra-navi-desktop",
        active: false,
        minimized: false,
        pid: this.ownPid,
        fullScreen: false,
        dialog: false,
        x: this.kwinCompanionRect.x,
        y: this.kwinCompanionRect.y,
        width: this.kwinCompanionRect.width,
        height: this.kwinCompanionRect.height,
      });
    }
    if (win) {
      const priv = this.isWindowPrivateOrExcluded(win);
      windows.push({
        id: win.id,
        title: priv ? PRIVATE_WINDOW_TITLE : win.title,
        app: win.app,
        active: true,
        minimized: win.minimized,
        pid: win.pid,
        fullScreen: win.fullScreen,
        dialog: win.dialog,
        x: win.rect.x,
        y: win.rect.y,
        width: win.rect.width,
        height: win.rect.height,
      });
    }
    this.cachedLayout = {
      windows,
      width: this.kwinDesktopSize.width,
      height: this.kwinDesktopSize.height,
    };
    this.cachedLayoutAtMs = this.now();

    if (!win) {
      this.activeWindowFullScreen = false;
      this.activeWindowPrivate = false;
      this.activeTarget = null;
      return;
    }

    if (isOwnWindow(win, this.ownPid, this.ownApps)) {
      // Never perch on Astra's own windows. Hold any existing non-private work perch calmly.
      return;
    }

    if (win.fullScreen) {
      this.activeWindowFullScreen = true;
      this.activeWindowPrivate = false;
      this.activeTarget = null;
      return;
    }

    if (this.isWindowPrivateOrExcluded(win)) {
      this.activeWindowFullScreen = false;
      this.activeWindowPrivate = true;
      this.activeTarget = null;
      return;
    }

    this.activeWindowFullScreen = false;
    this.activeWindowPrivate = false;
    if (win.minimized || win.rect.width < 160 || win.rect.height < 90) {
      this.activeTarget = null;
      return;
    }

    this.activeTarget = {
      id: win.id,
      rect: { ...win.rect },
      maximized: win.maximized,
      fullScreen: false,
      minimized: false,
      displayId: win.displayId,
    };
  }

  private ingestLayoutWindows(windows: readonly WindowDetail[]): void {
    const active = windows.find((w) => w.active && !w.minimized && w.width > 0 && w.height > 0) ?? null;
    if (!active) {
      this.activeWindowFullScreen = false;
      this.activeWindowPrivate = false;
      this.activeTarget = null;
      return;
    }

    if (isOwnWindow(active, this.ownPid, this.ownApps)) {
      // Never perch on Astra's own windows. Hold existing work perch calmly if present.
      return;
    }

    if (active.fullScreen) {
      this.activeWindowFullScreen = true;
      this.activeWindowPrivate = false;
      this.activeTarget = null;
      return;
    }

    if (this.isWindowPrivateOrExcluded(active)) {
      this.activeWindowFullScreen = false;
      this.activeWindowPrivate = true;
      this.activeTarget = null;
      return;
    }

    this.activeWindowFullScreen = false;
    this.activeWindowPrivate = false;

    const displays = this.currentDisplays();
    const rawRect: PerchRect = {
      x: active.x,
      y: active.y,
      width: active.width,
      height: active.height,
    };
    const { dipRect, scaleFactor: inferredScale } = convertPhysicalWindowRectToDip(rawRect, {
      sourceIsPhysicalPixels: this.options.sourceIsPhysicalPixels,
      dpiScale: active.dpiScale,
      displays,
      platform: this.options.platform,
      getMainWindow: this.options.getMainWindow,
      screenToDipRect: this.options.screenToDipRect,
    });

    if (dipRect.width < 160 || dipRect.height < 90) {
      this.activeTarget = null;
      return;
    }

    this.activeTarget = {
      id: active.id,
      rect: dipRect,
      fullScreen: false,
      minimized: false,
      dpiScale: inferredScale,
    };
  }

  private applyStageRect(rect: PerchRect, isRestore: boolean): void {
    if (sameRect(this.lastAppliedRect, rect)) return;
    if (this.isWaylandBridgeBackend()) {
      if (!this.kwinBridge?.running) return;
      this.lastAppliedRect = { ...rect };
      if (this.kwinCompanionRect) {
        this.kwinCompanionRect = { ...this.kwinCompanionRect, x: rect.x, y: rect.y };
      }
      if (isRestore) {
        this.kwinBridge.sendRestore(rect.x, rect.y);
      } else {
        this.kwinBridge.sendMove(rect.x, rect.y);
      }
      return;
    }
    this.lastAppliedRect = { ...rect };
    if (this.backend === "electron-bounds") {
      this.options.setStageBounds({ ...rect });
    }
  }

  private computeRestoreRect(): PerchRect | null {
    const saved = this.savedStageRect;
    const current = this.currentStageBounds();
    if (!saved && !current) return null;
    const stageW = current?.width ?? saved?.width ?? 280;
    const stageH = current?.height ?? saved?.height ?? 430;
    const displays = this.currentDisplays();
    const display = resolveDisplayForRect(displays, saved ?? current);
    const wa = display.workArea;
    const rawX = saved ? saved.x + saved.width - stageW : wa.x + wa.width - stageW - 24;
    const rawY = saved ? saved.y + saved.height - stageH : wa.y + wa.height - stageH - 8;
    return {
      x: Math.round(Math.max(wa.x, Math.min(rawX, wa.x + wa.width - stageW))),
      y: Math.round(Math.max(wa.y, Math.min(rawY, wa.y + wa.height - stageH))),
      width: stageW,
      height: stageH,
    };
  }

  private handleGlobalPause(reason: Exclude<PerchPauseReason, null>): void {
    const travelOnly = !this.gate.enabled && this.isActive();
    // A restore home is computed at the size she was resized to.
    this.abandonStageReportWait();
    this.clearVisit();
    this.stopPollingTimers();
    this.setDodgePassThrough(false);
    this.cachedLayout = null;
    this.activeTarget = null;
    this.activeWindowFullScreen = false;
    this.activeWindowPrivate = false;

    if (reason === "hands-off" || reason === "screen-locked" || reason === "game-mode") {
      const restore = this.computeRestoreRect();
      if (restore) {
        this.applyStageRect(restore, true);
        this.engine.seedPosition(restore);
      }
    }
    this.stopAnimTimer();
    const stageBounds = this.currentStageBounds();
    this.emitState(
      "paused",
      reason,
      "parked",
      stageBounds,
      null,
      null,
      this.currentDisplays()[0]?.scaleFactor ?? 1,
      false,
      0,
      0,
      null,
      -14,
    );
    if (travelOnly) {
      // Perching is off, so nothing else needs the bridge: end the trip and keep the paused state.
      void this.deactivateAndRestore({
        emitOff: false,
        moveHome: reason === "hands-off" || reason === "screen-locked" || reason === "game-mode",
      });
    }
  }

  private createCompositorBridge(): PerchBridgeLike | null {
    if (this.compositorBackend === "kwin-wayland") {
      const kwinOpts = this.options.kwin;
      if (!kwinOpts) return null;
      return kwinOpts.createBridge
        ? kwinOpts.createBridge((ev) => this.handleKwinEvent(ev))
        : new KwinPerchBridge({
            appId: kwinOpts.appId,
            title: kwinOpts.title,
            ownPid: this.ownPid,
            scriptDir: kwinOpts.scriptDir,
            env: kwinOpts.env,
            onEvent: (ev) => this.handleKwinEvent(ev),
          });
    }

    if (
      this.compositorBackend === "hyprland-ipc" ||
      this.compositorBackend === "sway-wlroots" ||
      this.compositorBackend === "gnome-extension"
    ) {
      const wl = this.options.wayland;
      if (wl?.createBridge) {
        return wl.createBridge(this.compositorBackend, (ev) => this.handleKwinEvent(ev));
      }
      const registry = wl?.registry ?? defaultWaylandCompositorBridgeRegistry;
      return registry.createForKind(this.compositorBackend, {
        appId: wl?.appId ?? this.options.kwin?.appId ?? "astra-navi-desktop",
        title: wl?.title ?? this.options.kwin?.title ?? "Astra Navi",
        ownPid: this.ownPid,
        ownApps: this.ownApps,
        scriptDir: wl?.scriptDir ?? this.options.kwin?.scriptDir,
        env: wl?.env ?? this.options.kwin?.env,
        hyprlandSocketPath: wl?.hyprlandSocketPath,
        hyprlandEventSocketPath: wl?.hyprlandEventSocketPath,
        swaySocketPath: wl?.swaySocketPath,
        gnomePollIntervalMs: wl?.gnomePollIntervalMs,
        onEvent: (ev) => this.handleKwinEvent(ev),
      });
    }

    return null;
  }

  private async ensureKwinBridgeStarted(): Promise<void> {
    if (this.disposed || !this.isActive() || !this.isWaylandBridgeBackend()) return;
    if (this.kwinBridge?.running) return;
    if (this.kwinStopping) await this.kwinStopping.catch(() => undefined);
    if (this.disposed || !this.isActive()) return;
    if (this.kwinStarting) {
      await this.kwinStarting;
      return;
    }

    const bridge = this.createCompositorBridge();
    if (!bridge) {
      this.degradationMode = "unsupported";
      this.compositorBackend = "unsupported";
      this.backend = "unsupported";
      this.emitState("unsupported", null, "parked", null, null, null, 1, false, 0, 0, null, -14);
      return;
    }

    this.kwinBridge = bridge;
    // RB67: a new script keeps its own default corner until told otherwise.
    this.sentAnchorEdge = null;
    this.kwinStarting = bridge
      .start()
      .then((ok) => {
        if (!ok || this.disposed || !this.isActive()) {
          if (this.kwinBridge === bridge) this.kwinBridge = null;
          if (ok) void bridge.stop(null).catch(() => undefined);
          if (!ok && this.isActive() && !this.disposed) {
            this.clearVisit();
            this.degradationMode = bridge.degradationMode ?? "unsupported";
            this.compositorBackend = "unsupported";
            this.backend = "unsupported";
            this.emitState(
              "unsupported",
              null,
              "parked",
              null,
              null,
              null,
              1,
              false,
              0,
              0,
              null,
              -14,
            );
          }
          return false;
        }
        this.degradationMode = bridge.degradationMode ?? "native-compositor";
        this.kwinBridge = bridge;
        // Fly from where she stands now, not from the time the visit was asked for.
        if (this.visitRect) this.lastStepAtMs = this.now() - VISIT_ANIMATION_INTERVAL_MS;
        this.stepNow(this.now());
        return true;
      })
      .finally(() => {
        this.kwinStarting = null;
      });
    await this.kwinStarting;
  }

  private async deactivateAndRestore(
    opts: { emitOff?: boolean; moveHome?: boolean } = {},
  ): Promise<void> {
    const moveHome = opts.moveHome !== false;
    const session = this.travelSession;
    // The restore is computed at the size she was resized to; the bridge's report will not come.
    this.abandonStageReportWait();
    this.stageAnchoredByCompositor = false;
    this.clearVisit();
    this.stopTimers();
    this.setDodgePassThrough(false);
    this.cachedLayout = null;
    this.activeTarget = null;
    this.activeWindowFullScreen = false;
    this.activeWindowPrivate = false;
    this.kwinUserDragging = false;

    const restore = this.computeRestoreRect();
    const savedCorner = restore
      ? { right: restore.x + restore.width, bottom: restore.y + restore.height }
      : null;

    if (this.isWaylandBridgeBackend()) {
      if (this.kwinStarting) await this.kwinStarting.catch(() => undefined);
      const bridge = this.kwinBridge;
      this.kwinBridge = null;
      // RB67: the next session's script starts with its own default corner.
      this.sentAnchorEdge = null;
      const isKwin = this.compositorBackend === "kwin-wayland";
      const stopping = (async () => {
        if (bridge) {
          await bridge
            .stop(restore && moveHome ? { x: restore.x, y: restore.y } : null)
            .catch(() => undefined);
        }
        if (isKwin) {
          await Promise.resolve(this.options.kwin?.onRestoreCornerHelper?.(savedCorner)).catch(
            () => undefined,
          );
        }
      })();
      this.kwinStopping = stopping;
      await stopping.finally(() => {
        if (this.kwinStopping === stopping) this.kwinStopping = null;
      });
    } else if (this.backend === "electron-bounds" && restore && moveHome) {
      this.options.setStageBounds(restore);
    }

    // A visit started while the bridge was stopping owns the state now.
    if (session !== this.travelSession) return;
    this.lastAppliedRect = restore ? { ...restore } : null;
    this.lastStageSize = null;
    // At rest her window is resized without telling this controller: her body is at the bottom.
    this.stageAnchor = "bottom";
    this.savedStageRect = null;
    this.engine.reset();
    if (opts.emitOff !== false) {
      this.emitState("off", null, "parked", restore, null, null, 1, false, 0, 0, null, -14);
    }
  }

  private setDodgePassThrough(on: boolean): void {
    if (on === this.dodgePassThrough) return;
    this.dodgePassThrough = on;
    this.options.inputRegion?.setFullPassThrough(on);
    this.options.onDodgeClickThroughChange?.(on);
  }

  private ensureAnimTimer(): void {
    if (this.disposed) return;
    const intervalMs = this.visitMotion ? VISIT_ANIMATION_INTERVAL_MS : ANIMATION_INTERVAL_MS;
    if (this.animTimer !== null) {
      if (this.animTimerMs === intervalMs) return;
      this.stopAnimTimer();
    }
    this.animTimerMs = intervalMs;
    this.animTimer = setInterval(() => {
      this.stepNow(this.now());
    }, intervalMs);
    this.animTimer.unref();
  }

  private stopAnimTimer(): void {
    if (this.animTimer !== null) {
      clearInterval(this.animTimer);
      this.animTimer = null;
    }
  }

  private startPollingTimers(): void {
    if (this.cursorTimer === null) {
      this.cursorTimer = setInterval(() => {
        if (!this.gate.enabled || this.disposed) return;
        this.stepNow(this.now());
      }, CURSOR_POLL_MS);
      this.cursorTimer.unref();
    }
    this.scheduleNextLayoutPoll();
  }

  private scheduleNextLayoutPoll(): void {
    if (this.layoutTimer !== null || this.disposed || !this.gate.enabled) return;
    const carrying = this.now() - this.lastCarryAtMs < CARRY_BOOST_WINDOW_MS;
    const delay = carrying ? LAYOUT_POLL_CARRY_MS : LAYOUT_POLL_IDLE_MS;
    this.layoutTimer = setTimeout(() => {
      this.layoutTimer = null;
      if (!this.gate.enabled || this.disposed || this.backend !== "electron-bounds") return;
      void this.pollLayoutOnce().finally(() => {
        if (this.gate.enabled && !this.disposed && this.backend === "electron-bounds") {
          this.scheduleNextLayoutPoll();
        }
      });
    }, delay);
    this.layoutTimer.unref();
  }

  private stopPollingTimers(): void {
    if (this.cursorTimer !== null) {
      clearInterval(this.cursorTimer);
      this.cursorTimer = null;
    }
    if (this.layoutTimer !== null) {
      clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
  }

  private ensureKwinCursorRefreshTimer(): void {
    if (this.kwinCursorRefreshTimer !== null || this.disposed) return;
    this.kwinCursorRefreshTimer = setTimeout(() => {
      this.kwinCursorRefreshTimer = null;
      if (this.disposed || !this.gate.enabled || !this.isWaylandBridgeBackend()) return;
      if (this.now() - this.kwinCursorAtMs >= 180) {
        this.kwinBridge?.sendPoll?.();
      }
      this.stepNow(this.now());
    }, 240);
    this.kwinCursorRefreshTimer.unref();
  }

  private stopKwinCursorRefreshTimer(): void {
    if (this.kwinCursorRefreshTimer !== null) {
      clearTimeout(this.kwinCursorRefreshTimer);
      this.kwinCursorRefreshTimer = null;
    }
  }

  private stopTimers(): void {
    this.stopAnimTimer();
    this.stopPollingTimers();
    this.stopKwinCursorRefreshTimer();
  }

  private emitState(
    state: PerchState,
    pauseReason: PerchPauseReason,
    anchor: PerchAnchor,
    stageRect: PerchRect | null,
    targetRect: PerchRect | null,
    activeWindowRect: PerchRect | null,
    scaleFactor: number,
    dodging: boolean,
    dodgeOffsetPx: number,
    dodgeDirection: -1 | 0 | 1,
    cursorDistancePx: number | null,
    facingYawDeg: number,
    displayId: string | null = null,
    velocity: { x: number; y: number } = { x: 0, y: 0 },
  ): void {
    const enabled = this.gate.enabled;
    const baseDetail = formatPerchStatusDetail({
      enabled,
      state,
      backend: this.backend,
      pauseReason,
      anchor,
    });
    const label = compositorDisplayLabel(this.compositorBackend);
    const detail =
      state === "unsupported" && this.degradationMode === "portal-only"
        ? "Unavailable on this Wayland compositor (portal-only mode; install optional astra-navi-window-bridge@astranavi.app GNOME Shell extension or use KDE KWin, Hyprland, or Sway)."
        : label
          ? baseDetail.replace("KWin Wayland", label)
          : baseDetail;
    const nextStatus: PerchStatus = {
      enabled,
      state,
      backend: this.backend,
      pauseReason,
      anchor,
      detail,
    };
    const nextTelemetry: PerchTelemetry = {
      enabled,
      state,
      backend: this.backend,
      pauseReason,
      anchor,
      stageRect: stageRect ? { ...stageRect } : null,
      targetRect: targetRect ? { ...targetRect } : null,
      activeWindowRect: activeWindowRect ? { ...activeWindowRect } : null,
      displayId,
      scaleFactor,
      dodging,
      dodgeOffsetPx,
      dodgeDirection,
      cursorDistancePx,
      facingYawDeg,
      velocity: { x: velocity.x, y: velocity.y },
      hasSavedPosition: this.savedStageRect !== null,
      monitorHops: this.monitorHops,
      windowSwitches: this.windowSwitches,
      carryUpdates: this.carryUpdates,
      dodgeCount: this.dodgeCount,
    };
    const telemetryKey = JSON.stringify(nextTelemetry);
    if (telemetryKey !== this.lastTelemetryKey) {
      this.lastTelemetryKey = telemetryKey;
      this.telemetry = nextTelemetry;
      this.options.onTelemetryChange?.(this.getTelemetry());
    }

    const statusKey = `${nextStatus.enabled}|${nextStatus.state}|${nextStatus.backend}|${nextStatus.pauseReason ?? ""}|${nextStatus.anchor}|${nextStatus.detail}`;
    if (statusKey !== this.lastStatusKey) {
      this.lastStatusKey = statusKey;
      this.status = nextStatus;
      this.options.onStatusChange?.({ ...nextStatus });
    }
  }
}
