import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { KWIN_PRIVACY_FILTER } from "../core/desktop.ts";
import type { PlatformCompanionOverlay } from "../core/platform/adapter.ts";
import {
  BusError,
  DBUS_INTERFACE,
  DBUS_PATH,
  DBUS_SERVICE,
  openSessionBus,
  type BusCallReply,
  type SessionBus,
} from "../core/sessionBus.ts";
import type { PerchDisplay, PerchPoint, PerchRect } from "../shared/windowPerching.ts";

const run = promisify(execFile);

const PLUGIN_NAME = "astra-navi-desktop-helper";
const LEGACY_PLUGIN_NAME = "ai-chan-desktop-helper";
const COACH_HIGHLIGHT_PLUGIN = "astra-navi-coach-highlight";
const SUBTITLES_PLUGIN_NAME = "astra-navi-subtitles-helper";
const KWIN_SERVICE = "org.kde.KWin";
const PERCH_INTERFACE = "app.astranavi.WindowPerch";
const PERCH_PATH_PREFIX = "/app/astranavi/WindowPerch";
const PERCH_LONG_POLL_MS = 12_000;

export interface LinuxDesktopEnvironment {
  desktop: string;
  sessionType: string;
  isKdeWayland: boolean;
  isFlatpak: boolean;
  overlayMode: "kwin-script" | "gtk-layer-fallback" | "x11-overlay";
  notice: string | null;
}

export function detectLinuxDesktopEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): LinuxDesktopEnvironment {
  const desktop = (env["XDG_CURRENT_DESKTOP"] ?? env["DESKTOP_SESSION"] ?? "unknown").trim() || "unknown";
  const sessionType = (env["XDG_SESSION_TYPE"] ?? "unknown").trim().toLowerCase() || "unknown";
  const desktopUpper = desktop.toUpperCase();
  const isKde = desktopUpper.includes("KDE") || desktopUpper.includes("PLASMA");
  const isKdeWayland = sessionType === "wayland" && isKde;
  const isFlatpak = Boolean(env["FLATPAK_ID"]) || exists("/.flatpak-info");

  let overlayMode: LinuxDesktopEnvironment["overlayMode"] = "x11-overlay";
  if (isKdeWayland) {
    overlayMode = "kwin-script";
  } else if (sessionType === "wayland") {
    overlayMode = "gtk-layer-fallback";
  }

  const reasons: string[] = [];
  if (isFlatpak) {
    reasons.push(
      "Running inside a Flatpak sandbox: local host D-Bus calls, local voice servers, and shell automation require explicit portal/host permissions.",
    );
  }
  if (!isKdeWayland) {
    if (sessionType === "wayland") {
      reasons.push(
        `Non-KDE Wayland session detected (${desktop}): KWin overlay pinning and window automation are disabled; Astra falls back to standard always-on-top overlay behavior.`,
      );
    } else if (sessionType === "x11") {
      reasons.push(
        `X11 session detected (${desktop}): KWin Wayland helper is skipped; standard X11 always-on-top overlay and xclip/xsel clipboard fallbacks are used.`,
      );
    } else {
      reasons.push(
        `Desktop session (${desktop} / ${sessionType}) is not KDE Plasma on Wayland: KWin helper is skipped and Astra uses fallback overlay behavior.`,
      );
    }
  }

  return {
    desktop,
    sessionType,
    isKdeWayland,
    isFlatpak,
    overlayMode,
    notice: reasons.length > 0 ? reasons.join(" ") : null,
  };
}

/**
 * On Wayland a window cannot keep itself above others, hide from the taskbar or choose
 * where it sits; only the compositor can. On KDE Plasma we ask KWin to do those three
 * things for our window with a small script that lives only while the app runs. Nothing
 * is written to the user's KWin settings.
 *
 * Exported so the placing can be tested by running the script against a stand-in for KWin.
 */
export function helperScript(
  appId: string,
  title: string,
  margin: { right: number; bottom: number },
  initialCorner: { right: number; bottom: number } | null = null,
  ownPid = 0,
): string {
  const safeCorner =
    initialCorner &&
    Number.isFinite(initialCorner.right) &&
    Number.isFinite(initialCorner.bottom)
      ? `{ right: ${Math.round(initialCorner.right)}, bottom: ${Math.round(initialCorner.bottom)} }`
      : "null";
  const safeOwnPid = Number.isFinite(ownPid) && ownPid > 0 ? Math.trunc(ownPid) : 0;
  return `
var APP_ID = ${JSON.stringify(appId)};
var TITLE = ${JSON.stringify(title)};
var OWN_PID = ${safeOwnPid};
// Where the window's bottom-right corner belongs. The window grows and shrinks, and
// that corner is the part that must not move.
var corner = ${safeCorner};
var adopted = [];
// Counts moves made in a row without the window ending up where it was sent. If the
// compositor keeps refusing (the window cannot fit there), stop instead of fighting it.
var corrections = 0;

function place(w) {
  var g = w.frameGeometry;
  if (!g || g.width <= 0) return;
  var area = workspace.clientArea(KWin.PlacementArea, w);
  if (!corner) {
    corner = { right: area.x + area.width - ${margin.right}, bottom: area.y + area.height - ${margin.bottom} };
  }
  // The corner stays where it belongs, unless the window would then reach past an edge
  // of the screen (she stands near the left or top, and the panel beside her opens):
  // then it is moved in just far enough to be whole. The corner itself is not forgotten,
  // so she goes back to her place when the window shrinks again.
  var x = Math.max(area.x, Math.min(corner.right - g.width, area.x + area.width - g.width));
  var y = Math.max(area.y, Math.min(corner.bottom - g.height, area.y + area.height - g.height));
  if (Math.abs(g.x - x) < 1 && Math.abs(g.y - y) < 1) {
    corrections = 0;
    return;
  }
  if (corrections > 30) return;
  corrections += 1;
  w.frameGeometry = { x: x, y: y, width: g.width, height: g.height };
}

function isOwnApp(w) {
  return !!w && ((OWN_PID > 0 && w.pid === OWN_PID) || String(w.resourceClass) === APP_ID);
}

// The app's dialogs share its id; only the companion window itself is managed.
function isCompanion(w) {
  return isOwnApp(w) && w.normalWindow && String(w.caption) === TITLE;
}

function adopt(w) {
  var id = String(w.internalId);
  if (adopted.indexOf(id) !== -1) {
    place(w); // shown again after being hidden
    return;
  }
  adopted.push(id);
  w.keepAbove = true;
  w.skipTaskbar = true;
  w.skipPager = true;
  w.skipSwitcher = true;
  w.onAllDesktops = true;
  place(w);
  var dragging = false;
  w.interactiveMoveResizeStarted.connect(function () {
    dragging = true;
  });
  // Remember where the user dragged her, so hiding and showing does not reset it.
  w.interactiveMoveResizeFinished.connect(function () {
    dragging = false;
    corrections = 0;
    var g = w.frameGeometry;
    corner = { right: g.x + g.width, bottom: g.y + g.height };
  });
  // The app resized itself: put the corner back where it was.
  w.frameGeometryChanged.connect(function () {
    if (!dragging) place(w);
  });
}

function consider(w) {
  if (!isOwnApp(w)) return;
  if (isCompanion(w)) {
    adopt(w);
  } else if (!String(w.caption)) {
    // The title can arrive a moment after the window does.
    w.captionChanged.connect(function () {
      if (isCompanion(w)) adopt(w);
    });
  }
}

function everyWindow() {
  return workspace.windowList ? workspace.windowList() : workspace.clientList();
}

var windows = everyWindow();
for (var i = 0; i < windows.length; i++) consider(windows[i]);
(workspace.windowAdded || workspace.clientAdded).connect(consider);

// A changed screen layout makes the remembered corner meaningless; go back to the default one.
if (workspace.virtualScreenGeometryChanged) {
  workspace.virtualScreenGeometryChanged.connect(function () {
    corner = null;
    corrections = 0;
    var all = everyWindow();
    for (var i = 0; i < all.length; i++) if (isCompanion(all[i])) place(all[i]);
  });
}
`;
}

async function kwin(method: string, ...args: string[]): Promise<string> {
  const { stdout } = await run(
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

export function isKdeWayland(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    (env["XDG_SESSION_TYPE"] ?? "").trim().toLowerCase() === "wayland" &&
    ((env["XDG_CURRENT_DESKTOP"] ?? "").toUpperCase().includes("KDE") ||
      (env["XDG_CURRENT_DESKTOP"] ?? "").toUpperCase().includes("PLASMA"))
  );
}

/**
 * Loads the helper into KWin. Returns a function that removes it again, or null when
 * the helper could not be loaded (the app still works, just as an ordinary window).
 */
export async function installKwinHelper(options: {
  appId: string;
  /** The companion window's title; the app's other windows are left alone. */
  title: string;
  scriptPath: string;
  margin: { right: number; bottom: number };
  /** Optional saved bottom-right corner to restore instead of the default display corner. */
  initialCorner?: { right: number; bottom: number } | null;
  /** Optional process PID so unpackaged Electron builds match reliably alongside resourceClass. */
  ownPid?: number;
}): Promise<(() => Promise<void>) | null> {
  const remove = async (): Promise<void> => {
    for (const name of [PLUGIN_NAME, LEGACY_PLUGIN_NAME]) {
      try {
        await kwin("unloadScript", name);
      } catch {
        // Not loaded, or KWin is gone; either way there is nothing left to remove.
      }
    }
  };
  try {
    await mkdir(dirname(options.scriptPath), { recursive: true });
    await writeFile(
      options.scriptPath,
      helperScript(
        options.appId,
        options.title,
        options.margin,
        options.initialCorner ?? null,
        options.ownPid ?? 0,
      ),
      "utf8",
    );
    await remove(); // a copy left behind by a crash would otherwise run twice
    const reply = await kwin("loadScript", options.scriptPath, PLUGIN_NAME);
    // KWin answers with the script's id, or -1 when it would not load it.
    const id = Number(/int32\s+(-?\d+)/.exec(reply)?.[1] ?? Number.NaN);
    if (!Number.isInteger(id) || id < 0)
      throw new Error(`KWin refused the script (reply: ${reply.trim()})`);
    await kwin("start");
    return remove;
  } catch (error) {
    console.warn("[kwin] could not ask KWin to keep the window on top:", error);
    return null;
  }
}

/** Exposes KWin companion overlay installation through the `PlatformAdapter` contract. */
export function createLinuxCompanionOverlay(): PlatformCompanionOverlay {
  return {
    install: (options) => installKwinHelper(options),
  };
}

export interface KwinCoachBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Generates a read-only KWin script snippet for highlighting a "Show Me How" target region
 * with `JSON.stringify`-escaped bounds and label text.
 */
export function buildKwinCoachHighlightScript(bounds: KwinCoachBounds, label: string): string {
  const safeBounds = {
    x: Number.isFinite(bounds.x) ? Math.round(bounds.x) : 0,
    y: Number.isFinite(bounds.y) ? Math.round(bounds.y) : 0,
    width: Number.isFinite(bounds.width) ? Math.max(16, Math.round(bounds.width)) : 240,
    height: Number.isFinite(bounds.height) ? Math.max(16, Math.round(bounds.height)) : 40,
  };
  // eslint-disable-next-line no-control-regex
  const safeLabel = label.replace(/[\r\n\u0000-\u001f\u007f]/g, " ").trim().slice(0, 160);
  return `
var COACH_BOUNDS = ${JSON.stringify(safeBounds)};
var COACH_LABEL = ${JSON.stringify(safeLabel)};
function findCoachTarget() {
  var list = workspace.windowList ? workspace.windowList() : workspace.clientList();
  for (var i = 0; i < list.length; i++) {
    var w = list[i];
    if (!w || w.minimized || w.deleted) continue;
    var g = w.frameGeometry;
    if (!g) continue;
    if (COACH_BOUNDS.x >= g.x && COACH_BOUNDS.x <= g.x + g.width && COACH_BOUNDS.y >= g.y && COACH_BOUNDS.y <= g.y + g.height) {
      return w;
    }
  }
  return null;
}
var target = findCoachTarget();
if (target && workspace.showOutline) {
  workspace.showOutline(COACH_BOUNDS);
}
`;
}

/** Shows a "Show Me How" coach highlight on KDE Wayland or returns a fallback mode descriptor on X11/non-KDE Wayland. */
export async function showKwinCoachHighlight(options: {
  bounds: KwinCoachBounds;
  label: string;
  scriptPath?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ ok: boolean; mode: LinuxDesktopEnvironment["overlayMode"]; script: string }> {
  const envInfo = detectLinuxDesktopEnvironment(options.env ?? process.env);
  const script = buildKwinCoachHighlightScript(options.bounds, options.label);
  if (!envInfo.isKdeWayland || !options.scriptPath) {
    return { ok: true, mode: envInfo.overlayMode, script };
  }
  try {
    await mkdir(dirname(options.scriptPath), { recursive: true });
    await writeFile(options.scriptPath, script, "utf8");
    await kwin("unloadScript", COACH_HIGHLIGHT_PLUGIN).catch(() => undefined);
    const reply = await kwin("loadScript", options.scriptPath, COACH_HIGHLIGHT_PLUGIN);
    const id = Number(/int32\s+(-?\d+)/.exec(reply)?.[1] ?? Number.NaN);
    if (Number.isInteger(id) && id >= 0) {
      await kwin("start");
      return { ok: true, mode: "kwin-script", script };
    }
  } catch {
    // Non-fatal fallback to renderer overlay
  }
  return { ok: false, mode: envInfo.overlayMode, script };
}

/** Clears any active KWin "Show Me How" highlight outline/script cleanly. */
export async function clearKwinCoachHighlight(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (!isKdeWayland(env)) return;
  await kwin("unloadScript", COACH_HIGHLIGHT_PLUGIN).catch(() => undefined);
}

// ---------- KDE Plasma 6 Wayland Live Subtitles Overlay Helper ----------

export interface SubtitlesOverlayHelperScriptOptions {
  appId: string;
  title: string;
  bottomMarginPx: number;
  ownPid?: number;
}

/**
 * Generates the KDE Plasma 6 Wayland KWin helper script for the click-through Live Subtitles
 * caption overlay window. Runs under its own independent plugin name
 * (`astra-navi-subtitles-helper`) so it never collides with `astra-navi-desktop-helper` or
 * `KwinPerchBridge`.
 *
 * Invariants:
 * - Zero `print()` / `console.*` calls; every handler wrapped in `try/catch`.
 * - Never touches `workspace.activeWindow` (zero focus theft).
 * - Anchors only Astra's subtitle overlay window (`OWN_PID`/`APP_ID` + exact title) at
 *   bottom-center of the active display's placement area with `keepAbove`, `skipTaskbar`,
 *   `skipPager`, `skipSwitcher`, and `onAllDesktops`.
 */
export function subtitlesOverlayHelperScript(
  options: SubtitlesOverlayHelperScriptOptions,
): string {
  const safeOwnPid =
    typeof options.ownPid === "number" && Number.isFinite(options.ownPid) && options.ownPid > 0
      ? Math.trunc(options.ownPid)
      : 0;
  const safeMargin = Math.max(8, Math.round(options.bottomMarginPx));
  return `(function () {
  var APP_ID = ${asciiJson(options.appId)};
  var TITLE = ${asciiJson(options.title)};
  var OWN_PID = ${safeOwnPid};
  var MARGIN_BOTTOM = ${safeMargin};
  var adopted = [];
  var corrections = 0;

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

  function isSubtitleOverlay(w) {
    try {
      return isOwnApp(w) && String(w.caption) === TITLE;
    } catch (e) {
      return false;
    }
  }

  function activeAreaFor(w) {
    try {
      var active = workspace.activeWindow;
      var targetScreen = null;
      if (active && !active.deleted && !isOwnApp(active) && active.output) {
        targetScreen = active.output;
      } else if (workspace.activeScreen) {
        targetScreen = workspace.activeScreen;
      }
      if (targetScreen && workspace.currentDesktop !== undefined) {
        var area = workspace.clientArea(KWin.PlacementArea, targetScreen, workspace.currentDesktop);
        if (area && area.width > 0 && area.height > 0) return area;
      }
    } catch (e) {}
    try {
      var fallback = workspace.clientArea(KWin.PlacementArea, w);
      if (fallback && fallback.width > 0 && fallback.height > 0) return fallback;
    } catch (e2) {}
    return null;
  }

  function place(w) {
    try {
      if (!w || w.deleted) return;
      var g = w.frameGeometry;
      if (!g || !(g.width > 0) || !(g.height > 0)) return;
      var area = activeAreaFor(w);
      if (!area) return;
      var x = Math.round(area.x + (area.width - g.width) / 2);
      var rawY = Math.round(area.y + area.height - g.height - MARGIN_BOTTOM);
      var y = Math.max(area.y, Math.min(rawY, area.y + area.height - g.height));
      if (Math.abs(g.x - x) < 1 && Math.abs(g.y - y) < 1) {
        corrections = 0;
        return;
      }
      if (corrections > 30) return;
      corrections += 1;
      w.frameGeometry = { x: x, y: y, width: g.width, height: g.height };
    } catch (e) {}
  }

  function adopt(w) {
    try {
      var id = String(w.internalId);
      if (adopted.indexOf(id) !== -1) {
        corrections = 0;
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
      corrections = 0;
      place(w);
      if (w.frameGeometryChanged && w.frameGeometryChanged.connect) {
        w.frameGeometryChanged.connect(function () {
          place(w);
        });
      }
    } catch (e) {}
  }

  function consider(w) {
    try {
      if (!isOwnApp(w)) return;
      if (isSubtitleOverlay(w)) {
        adopt(w);
      } else if (!String(w.caption) && w.captionChanged && w.captionChanged.connect) {
        w.captionChanged.connect(function () {
          if (isSubtitleOverlay(w)) adopt(w);
        });
      }
    } catch (e) {}
  }

  function placeAllOverlays() {
    try {
      corrections = 0;
      var all = everyWindow();
      for (var i = 0; i < all.length; i++) {
        if (isSubtitleOverlay(all[i])) place(all[i]);
      }
    } catch (e) {}
  }

  var existing = everyWindow();
  for (var i = 0; i < existing.length; i++) consider(existing[i]);
  var added = workspace.windowAdded || workspace.clientAdded;
  if (added && added.connect) added.connect(consider);
  if (workspace.windowActivated && workspace.windowActivated.connect) {
    workspace.windowActivated.connect(function () {
      placeAllOverlays();
    });
  }
  if (workspace.screensChanged && workspace.screensChanged.connect) {
    workspace.screensChanged.connect(placeAllOverlays);
  }
  if (workspace.virtualScreenGeometryChanged && workspace.virtualScreenGeometryChanged.connect) {
    workspace.virtualScreenGeometryChanged.connect(placeAllOverlays);
  }
})();
`;
}

/**
 * Installs the KDE Plasma 6 Wayland KWin helper for the click-through Live Subtitles overlay
 * window. Returns an async cleanup function that unloads `astra-navi-subtitles-helper` cleanly,
 * or `null` if KWin could not load the script.
 */
export async function installKwinSubtitlesHelper(options: {
  appId: string;
  title: string;
  scriptPath: string;
  bottomMarginPx: number;
  ownPid?: number;
}): Promise<(() => Promise<void>) | null> {
  const remove = async (): Promise<void> => {
    try {
      await kwin("unloadScript", SUBTITLES_PLUGIN_NAME);
    } catch {
      // Not loaded or KWin gone.
    }
    await rm(options.scriptPath, { force: true }).catch(() => undefined);
  };
  try {
    await mkdir(dirname(options.scriptPath), { recursive: true, mode: 0o700 });
    await writeFile(
      options.scriptPath,
      subtitlesOverlayHelperScript({
        appId: options.appId,
        title: options.title,
        bottomMarginPx: options.bottomMarginPx,
        ownPid: options.ownPid ?? 0,
      }),
      { encoding: "utf8", mode: 0o600 },
    );
    await kwin("unloadScript", SUBTITLES_PLUGIN_NAME).catch(() => undefined);
    const reply = await kwin("loadScript", options.scriptPath, SUBTITLES_PLUGIN_NAME);
    const id = Number(/int32\s+(-?\d+)/.exec(reply)?.[1] ?? Number.NaN);
    if (!Number.isInteger(id) || id < 0) {
      throw new Error(`KWin refused the subtitles helper script (reply: ${reply.trim()})`);
    }
    await kwin("start");
    return remove;
  } catch (error) {
    await rm(options.scriptPath, { force: true }).catch(() => undefined);
    console.warn("[kwin] could not anchor subtitles overlay on Wayland:", error);
    return null;
  }
}

// ---------- KDE Plasma 6 Wayland Window Perching Bridge ----------

function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[^ -~]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export interface KwinPerchActiveWindow {
  id: string;
  app: string;
  /** Always scrubbed inside KWin to `PRIVATE_WINDOW_TITLE` when canonical private filters match. */
  title: string;
  privateInKwin: boolean;
  pid: number;
  fullScreen: boolean;
  minimized: boolean;
  maximized: boolean;
  dialog: boolean;
  normalWindow: boolean;
  displayId: string | null;
  rect: PerchRect;
}

export interface KwinPerchEvent {
  type:
    | "init"
    | "active"
    | "geom"
    | "cursor"
    | "screens"
    | "companion"
    | "user-drag-start"
    | "user-drag-end";
  companionRect: PerchRect | null;
  userDragging: boolean;
  cursor: PerchPoint | null;
  displays?: PerchDisplay[];
  desktopSize?: { width: number; height: number };
  active?: KwinPerchActiveWindow | null;
}

export interface PerchHelperScriptOptions {
  appId: string;
  title: string;
  ownPid?: number;
  to: { bus: string; path: string; iface: string; mark: string };
}

/**
 * Generates the KDE Plasma 6 Wayland Window Perching KWin script.
 *
 * Security & privacy invariants:
 * - Zero `print()` / `console.*` calls and all handlers wrapped in `try/catch` so no
 *   window title or error text ever reaches KWin's log or `journalctl --user`.
 * - Embeds `KWIN_PRIVACY_FILTER` inside KWin so canonical password managers, private/incognito
 *   tabs, and banking titles are replaced with `PRIVATE_WINDOW_TITLE` before leaving KWin.
 * - Zero user-configured skip lists or exclusion rules are written into the cache script file;
 *   user exclusions run strictly in RAM inside the main process.
 * - Moves Astra's stage window solely via `companion.frameGeometry = ...` without ever touching
 *   `workspace.activeWindow` (zero focus theft).
 *
 * RB67: when her window's size changes (a commit from Electron lands a frame or more after the
 * resize), the script keeps its top-right or bottom-right corner (the `anchor` command) in the same
 * compositor tick, as the static corner helper does at home, and only then reports the rect.
 */
export function perchHelperScript(options: PerchHelperScriptOptions): string {
  const target = `${asciiJson(options.to.bus)}, ${asciiJson(options.to.path)}, ${asciiJson(options.to.iface)}`;
  const safeOwnPid =
    typeof options.ownPid === "number" && Number.isFinite(options.ownPid) && options.ownPid > 0
      ? Math.trunc(options.ownPid)
      : 0;
  return `(function () {
  var APP_ID = ${asciiJson(options.appId)};
  var TITLE = ${asciiJson(options.title)};
  var OWN_PID = ${safeOwnPid};
  var MARK = ${asciiJson(options.to.mark)};
${KWIN_PRIVACY_FILTER}
  var stopped = false;
  var companion = null;
  var adoptedIds = [];
  var hookedIds = [];
  var userDragging = false;
  var applyingMove = false;
  var lastCompanionSize = null;
  // RB67: when her window's size changes, the corner kept is its top-right ("top") or its
  // bottom-right ("bottom", where her body is drawn at home, as the static corner helper keeps).
  var anchorEdge = "bottom";
  // The corner she belongs at, { right, top, bottom }. Set where she is put on purpose: adoption, a
  // move this script applies, the user's drag, an anchor command. Never by this script's own
  // re-placing, so a grow clamped at a screen edge does not stick once she shrinks again.
  var held = null;
  var lastCursorSentAt = 0;
  var lastGeomSentAt = 0;

  function everyWindow() {
    try {
      return workspace.windowList ? workspace.windowList() : workspace.clientList();
    } catch (e) {
      return [];
    }
  }

  function isOwnApp(w) {
    try {
      if (!w) return false;
      if (OWN_PID > 0 && w.pid === OWN_PID) return true;
      return String(w.resourceClass) === APP_ID;
    } catch (e) {
      return false;
    }
  }

  function isCompanion(w) {
    try {
      return !!w && !w.deleted && isOwnApp(w) && !!w.normalWindow && String(w.caption) === TITLE;
    } catch (e) {
      return false;
    }
  }

  function rectOf(g) {
    if (!g || !(g.width > 0) || !(g.height > 0)) return null;
    return {
      x: Math.round(g.x),
      y: Math.round(g.y),
      width: Math.round(g.width),
      height: Math.round(g.height)
    };
  }

  function readCompanionRect() {
    try {
      var c = ensureCompanion();
      return c ? rectOf(c.frameGeometry) : null;
    } catch (e) {
      return null;
    }
  }

  function readCursor() {
    try {
      var p = workspace.cursorPos;
      if (!p || typeof p.x !== "number" || typeof p.y !== "number") return null;
      return { x: Math.round(p.x), y: Math.round(p.y) };
    } catch (e) {
      return null;
    }
  }

  function readDisplays() {
    var out = [];
    try {
      var screens = workspace.screens || [];
      var desktop = workspace.currentDesktop;
      for (var i = 0; i < screens.length; i++) {
        var s = screens[i];
        if (!s) continue;
        var bounds = rectOf(s.geometry);
        var work = null;
        try {
          work = rectOf(workspace.clientArea(KWin.PlacementArea, s, desktop));
        } catch (e1) {
          try {
            work = rectOf(workspace.clientArea(KWin.WorkArea, s, desktop));
          } catch (e2) {
            work = bounds;
          }
        }
        if (!work) work = bounds;
        if (!work) continue;
        var scale = typeof s.devicePixelRatio === "number" && s.devicePixelRatio > 0 ? s.devicePixelRatio : 1;
        out.push({
          id: String(s.name || ("screen-" + i)),
          workArea: work,
          bounds: bounds || work,
          scaleFactor: scale,
          primary: i === 0
        });
      }
    } catch (e) {}
    if (out.length === 0) {
      try {
        var vs = workspace.virtualScreenSize;
        if (vs && vs.width > 0 && vs.height > 0) {
          var fallbackArea = { x: 0, y: 0, width: Math.round(vs.width), height: Math.round(vs.height) };
          out.push({ id: "primary", workArea: fallbackArea, bounds: fallbackArea, scaleFactor: 1, primary: true });
        }
      } catch (e) {}
    }
    return out;
  }

  function readDesktopSize() {
    try {
      var s = workspace.virtualScreenSize;
      if (s && s.width > 0 && s.height > 0) {
        return { width: Math.round(s.width), height: Math.round(s.height) };
      }
    } catch (e) {}
    return { width: 1920, height: 1080 };
  }

  function isPerchableWindow(w) {
    if (!w || w.deleted) return false;
    if (w.dock || w.desktopWindow || w.splash || w.tooltip || w.notification || w.onScreenDisplay || w.popupWindow) {
      return false;
    }
    return !!(w.normalWindow || w.dialog);
  }

  function describeActive(w) {
    try {
      if (!isPerchableWindow(w)) return null;
      var r = rectOf(w.frameGeometry);
      if (!r) return null;
      var app = String(w.resourceClass || "");
      var cap = String(w.caption || "");
      var priv = privateWindow(app, cap);
      var maxMode = typeof w.maximizeMode === "number" ? w.maximizeMode : 0;
      return {
        id: String(w.internalId),
        app: app,
        title: priv ? ${asciiJson("Private window")} : cap.slice(0, 160),
        privateInKwin: !!priv,
        pid: typeof w.pid === "number" ? w.pid : -1,
        fullScreen: !!w.fullScreen,
        minimized: !!w.minimized,
        maximized: maxMode === 3,
        dialog: !!(w.dialog || w.transient),
        normalWindow: !!w.normalWindow,
        displayId: w.output && w.output.name ? String(w.output.name) : null,
        rect: r
      };
    } catch (e) {
      return null;
    }
  }

  function selectTargetWindow() {
    try {
      var a = workspace.activeWindow;
      if (a && !a.deleted && !isOwnApp(a) && isPerchableWindow(a)) return a;
      // When Astra's own window (stage or Settings) is focused, fall back to the topmost
      // real desktop window right behind her in stackingOrder so toggling perching in Settings
      // or clicking her stage perches/stays calmly on the user's real work window.
      var pile = workspace.stackingOrder || everyWindow();
      for (var i = pile.length - 1; i >= 0; i--) {
        var cand = pile[i];
        if (cand && !cand.deleted && !cand.minimized && !isOwnApp(cand) && isPerchableWindow(cand)) {
          return cand;
        }
      }
      return a;
    } catch (e) {
      return null;
    }
  }

  function sendEvent(type, includeFull) {
    if (stopped) return;
    try {
      var payload = {
        type: type,
        companionRect: readCompanionRect(),
        userDragging: userDragging,
        cursor: readCursor()
      };
      if (includeFull) {
        payload.displays = readDisplays();
        payload.desktopSize = readDesktopSize();
        payload.active = describeActive(selectTargetWindow());
      }
      callDBus(${target}, "Event", MARK, JSON.stringify(payload));
    } catch (e) {}
  }

  function holdCorner(w) {
    try {
      var g = rectOf(w.frameGeometry);
      if (g) held = { right: g.x + g.width, top: g.y, bottom: g.y + g.height };
    } catch (e) {}
  }

  // RB67: her window's size changed: put the held corner back in this same compositor tick,
  // clamped into the work area exactly as the static corner helper's place() does.
  function keepHeldCorner(w, g) {
    try {
      if (!held) {
        holdCorner(w);
        return;
      }
      var area = workspace.clientArea(KWin.PlacementArea, w);
      var x = held.right - g.width;
      var y = anchorEdge === "top" ? held.top : held.bottom - g.height;
      x = Math.max(area.x, Math.min(x, area.x + area.width - g.width));
      y = Math.max(area.y, Math.min(y, area.y + area.height - g.height));
      if (Math.abs(g.x - x) < 1 && Math.abs(g.y - y) < 1) return;
      applyingMove = true;
      try {
        w.frameGeometry = { x: x, y: y, width: g.width, height: g.height };
      } finally {
        applyingMove = false;
      }
    } catch (e) {}
  }

  function adoptCompanion(w) {
    try {
      companion = w;
      var id = String(w.internalId);
      if (adoptedIds.indexOf(id) !== -1) {
        sendEvent("companion", true);
        return;
      }
      adoptedIds.push(id);
      if (adoptedIds.length > 32) adoptedIds.shift();
      w.keepAbove = true;
      w.skipTaskbar = true;
      w.skipPager = true;
      w.skipSwitcher = true;
      w.onAllDesktops = true;
      var g0 = rectOf(w.frameGeometry);
      if (g0) lastCompanionSize = { width: g0.width, height: g0.height };
      holdCorner(w);
      if (w.interactiveMoveResizeStarted && w.interactiveMoveResizeStarted.connect) {
        w.interactiveMoveResizeStarted.connect(function () {
          userDragging = true;
          sendEvent("user-drag-start", false);
        });
      }
      if (w.interactiveMoveResizeFinished && w.interactiveMoveResizeFinished.connect) {
        w.interactiveMoveResizeFinished.connect(function () {
          userDragging = false;
          // Where the user dropped her is where she belongs now.
          holdCorner(w);
          sendEvent("user-drag-end", true);
        });
      }
      if (w.frameGeometryChanged && w.frameGeometryChanged.connect) {
        w.frameGeometryChanged.connect(function () {
          if (userDragging) return;
          var g = rectOf(w.frameGeometry);
          if (!g) return;
          var sizeChanged = !lastCompanionSize || g.width !== lastCompanionSize.width || g.height !== lastCompanionSize.height;
          if (sizeChanged) {
            lastCompanionSize = { width: g.width, height: g.height };
            keepHeldCorner(w, g);
            // Tells the app the final rect, after the corner was kept.
            sendEvent("companion", true);
          } else if (!applyingMove) {
            return;
          }
        });
      }
      sendEvent("companion", true);
    } catch (e) {}
  }

  function ensureCompanion() {
    try {
      if (companion && !companion.deleted && isCompanion(companion)) return companion;
      var list = everyWindow();
      for (var i = 0; i < list.length; i++) {
        if (isCompanion(list[i])) {
          adoptCompanion(list[i]);
          return companion;
        }
      }
    } catch (e) {}
    return null;
  }

  function hookTarget(w) {
    try {
      if (!w || w.deleted || isCompanion(w)) return;
      var id = String(w.internalId);
      if (hookedIds.indexOf(id) !== -1) return;
      hookedIds.push(id);
      if (hookedIds.length > 400) hookedIds.shift();
      var onGeom = function (immediate) {
        try {
          if (w !== workspace.activeWindow) return;
          var now = Date.now();
          if (!immediate && now - lastGeomSentAt < 16) return;
          lastGeomSentAt = now;
          sendEvent("geom", true);
        } catch (e) {}
      };
      if (w.frameGeometryChanged && w.frameGeometryChanged.connect) {
        w.frameGeometryChanged.connect(function () { onGeom(false); });
      }
      if (w.interactiveMoveResizeStepped && w.interactiveMoveResizeStepped.connect) {
        w.interactiveMoveResizeStepped.connect(function () { onGeom(false); });
      }
      if (w.interactiveMoveResizeFinished && w.interactiveMoveResizeFinished.connect) {
        w.interactiveMoveResizeFinished.connect(function () { onGeom(true); });
      }
      if (w.minimizedChanged && w.minimizedChanged.connect) {
        w.minimizedChanged.connect(function () { if (w === workspace.activeWindow) sendEvent("active", true); });
      }
      if (w.fullScreenChanged && w.fullScreenChanged.connect) {
        w.fullScreenChanged.connect(function () { if (w === workspace.activeWindow) sendEvent("active", true); });
      }
      if (w.maximizedChanged && w.maximizedChanged.connect) {
        w.maximizedChanged.connect(function () { if (w === workspace.activeWindow) sendEvent("active", true); });
      }
      if (w.outputChanged && w.outputChanged.connect) {
        w.outputChanged.connect(function () { if (w === workspace.activeWindow) sendEvent("active", true); });
      }
      if (w.captionChanged && w.captionChanged.connect) {
        w.captionChanged.connect(function () { if (w === workspace.activeWindow) sendEvent("active", true); });
      }
      if (w.closed && w.closed.connect) {
        w.closed.connect(function () { sendEvent("active", true); });
      }
    } catch (e) {}
  }

  function considerWindow(w) {
    try {
      if (!w || w.deleted) return;
      if (isOwnApp(w)) {
        if (isCompanion(w)) {
          adoptCompanion(w);
        } else if (!String(w.caption) && w.captionChanged && w.captionChanged.connect) {
          w.captionChanged.connect(function () {
            if (isCompanion(w)) adoptCompanion(w);
          });
        }
        return;
      }
      if (isPerchableWindow(w)) hookTarget(w);
    } catch (e) {}
  }

  function applyMove(x, y, force) {
    try {
      var c = ensureCompanion();
      if (!c || (!force && userDragging)) return;
      var g = c.frameGeometry;
      if (!g || !(g.width > 0) || !(g.height > 0)) return;
      var nx = Math.round(x);
      var ny = Math.round(y);
      if (Math.abs(g.x - nx) < 1 && Math.abs(g.y - ny) < 1) return;
      applyingMove = true;
      try {
        c.frameGeometry = { x: nx, y: ny, width: g.width, height: g.height };
      } finally {
        applyingMove = false;
      }
      // The app put her here: this is the corner to keep. Read back, in case KWin adjusted it.
      holdCorner(c);
    } catch (e) {}
  }

  function applyAnchor(edge) {
    try {
      if (edge !== "top" && edge !== "bottom") return;
      anchorEdge = edge;
      var c = ensureCompanion();
      if (c) holdCorner(c);
    } catch (e) {}
  }

  function pollCmd() {
    if (stopped) return;
    try {
      callDBus(${target}, "NextCmd", MARK, function (raw) {
        if (stopped) return;
        try {
          if (typeof raw === "string" && raw.length > 0) {
            var cmd = JSON.parse(raw);
            if (cmd && cmd.cmd === "stop") {
              stopped = true;
              return;
            }
            if (cmd && cmd.cmd === "poll") {
              sendEvent("cursor", false);
            } else if (cmd && (cmd.cmd === "move" || cmd.cmd === "restore") && typeof cmd.x === "number" && typeof cmd.y === "number") {
              applyMove(cmd.x, cmd.y, cmd.cmd === "restore");
            } else if (cmd && cmd.cmd === "anchor") {
              applyAnchor(cmd.edge);
            }
          }
        } catch (e) {}
        pollCmd();
      });
    } catch (e) {}
  }

  var existing = everyWindow();
  for (var i = 0; i < existing.length; i++) considerWindow(existing[i]);
  var added = workspace.windowAdded || workspace.clientAdded;
  if (added && added.connect) added.connect(considerWindow);
  if (workspace.windowActivated && workspace.windowActivated.connect) {
    workspace.windowActivated.connect(function (w) {
      if (w) considerWindow(w);
      sendEvent("active", true);
    });
  }
  if (workspace.cursorPosChanged && workspace.cursorPosChanged.connect) {
    workspace.cursorPosChanged.connect(function () {
      var now = Date.now();
      if (now - lastCursorSentAt < 24) return;
      lastCursorSentAt = now;
      sendEvent("cursor", false);
    });
  }
  if (workspace.screensChanged && workspace.screensChanged.connect) {
    workspace.screensChanged.connect(function () { sendEvent("screens", true); });
  }
  if (workspace.virtualScreenGeometryChanged && workspace.virtualScreenGeometryChanged.connect) {
    workspace.virtualScreenGeometryChanged.connect(function () { sendEvent("screens", true); });
  }

  sendEvent("init", true);
  pollCmd();
})();
`;
}

export interface KwinPerchBridgeOptions {
  appId: string;
  title: string;
  ownPid?: number;
  scriptDir: string;
  env?: NodeJS.ProcessEnv;
  onEvent(event: KwinPerchEvent): void;
}

type PendingCommand =
  | { cmd: "move"; x: number; y: number }
  | { cmd: "restore"; x: number; y: number }
  | { cmd: "poll" }
  | { cmd: "stop" };

/** RB67: which corner of her window the perch script keeps when the window's size changes. */
type AnchorCommand = { cmd: "anchor"; edge: "top" | "bottom" };

/**
 * Bidirectional authenticated D-Bus bridge between the Electron main process and KWin's
 * live Wayland compositor script (`perchHelperScript`).
 *
 * - Authenticates every incoming D-Bus call to `org.kde.KWin`'s resolved unique name
 *   and a fresh 16-byte random per-session mark (`AccessDenied` otherwise).
 * - Coalesces `move(x, y)` updates (latest-wins) and delivers them sub-millisecond
 *   via a non-blocking long-poll `NextCmd` reply on `SessionBus`.
 */
export class KwinPerchBridge {
  private readonly options: KwinPerchBridgeOptions;
  private bus: SessionBus | null = null;
  private scriptFile: string | null = null;
  private started = false;
  private stopping = false;
  private queuedCmd: PendingCommand | null = null;
  /** Kept apart from `queuedCmd`, whose latest-wins slot would let a move drop it. */
  private queuedAnchor: AnchorCommand | null = null;
  private waitingReply: {
    resolve: (reply: BusCallReply) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private restoreDeliveredResolve: (() => void) | null = null;

  constructor(options: KwinPerchBridgeOptions) {
    this.options = options;
  }

  get running(): boolean {
    return this.started && !this.stopping && this.bus !== null;
  }

  async start(): Promise<boolean> {
    if (this.started) return true;
    this.stopping = false;
    let bus: SessionBus;
    try {
      bus = await openSessionBus(this.options.env);
    } catch {
      return false;
    }

    const mark = `PERCH${randomBytes(12).toString("hex")}`;
    const path = `${PERCH_PATH_PREFIX}/${mark}`;
    const file = join(this.options.scriptDir, `kwin-perch-${mark.toLowerCase()}.js`);
    let loaded = false;

    try {
      const [owner] = await bus.call(DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE, "GetNameOwner", "s", [
        KWIN_SERVICE,
      ]);
      const kwinOwner = String(owner);
      if (!kwinOwner) throw new Error("KWin is not on the session bus.");

      bus.serve(path, (call) => {
        if (
          call.sender !== kwinOwner ||
          call.interface !== PERCH_INTERFACE ||
          call.body[0] !== mark
        ) {
          throw new BusError("org.freedesktop.DBus.Error.AccessDenied", "");
        }
        if (call.member === "Event" && call.signature === "ss") {
          try {
            const parsed = JSON.parse(String(call.body[1])) as KwinPerchEvent;
            if (parsed && typeof parsed.type === "string") {
              this.options.onEvent(parsed);
            }
          } catch {
            // Drop malformed payload silently without logging window content.
          }
          return undefined;
        }
        if (call.member === "NextCmd" && call.signature === "s") {
          if (this.restoreDeliveredResolve) {
            const done = this.restoreDeliveredResolve;
            this.restoreDeliveredResolve = null;
            done();
          }
          // The corner goes first: it must be in place before her next size lands.
          if (this.queuedAnchor) {
            const anchor = this.queuedAnchor;
            this.queuedAnchor = null;
            return { signature: "s", body: [JSON.stringify(anchor)] };
          }
          if (this.queuedCmd) {
            const next = this.queuedCmd;
            this.queuedCmd = null;
            return { signature: "s", body: [JSON.stringify(next)] };
          }
          return new Promise<BusCallReply>((resolve) => {
            if (this.waitingReply) {
              clearTimeout(this.waitingReply.timer);
              this.waitingReply.resolve({ signature: "s", body: ['{"cmd":"noop"}'] });
              this.waitingReply = null;
            }
            const timer = setTimeout(() => {
              if (this.waitingReply?.resolve === resolve) {
                this.waitingReply = null;
              }
              resolve({ signature: "s", body: ['{"cmd":"noop"}'] });
            }, PERCH_LONG_POLL_MS);
            timer.unref();
            this.waitingReply = { resolve, timer };
          });
        }
        throw new BusError("org.freedesktop.DBus.Error.UnknownMethod", "");
      });

      await mkdir(this.options.scriptDir, { recursive: true, mode: 0o700 });
      const script = perchHelperScript({
        appId: this.options.appId,
        title: this.options.title,
        ownPid: this.options.ownPid,
        to: { bus: bus.uniqueName, path, iface: PERCH_INTERFACE, mark },
      });
      await writeFile(file, script, { mode: 0o600 });
      this.scriptFile = file;

      // Replace the static corner helper cleanly so both scripts never fight over frameGeometry.
      for (const name of [PLUGIN_NAME, LEGACY_PLUGIN_NAME]) {
        await bus
          .call(KWIN_SERVICE, "/Scripting", "org.kde.kwin.Scripting", "unloadScript", "s", [name])
          .catch(() => undefined);
      }
      const [id] = await bus.call(
        KWIN_SERVICE,
        "/Scripting",
        "org.kde.kwin.Scripting",
        "loadScript",
        "ss",
        [file, PLUGIN_NAME],
      );
      if (typeof id !== "number" || id < 0) {
        throw new Error("KWin refused the perch helper script.");
      }
      loaded = true;
      // Mark running before KWin's Scripting.start so commands triggered by the immediate
      // initial `Event("init")` callback queue cleanly into the first `NextCmd` poll.
      this.bus = bus;
      this.started = true;
      await bus.call(KWIN_SERVICE, "/Scripting", "org.kde.kwin.Scripting", "start");
      return true;
    } catch {
      this.started = false;
      this.bus = null;
      this.queuedCmd = null;
      this.queuedAnchor = null;
      if (loaded) {
        await bus
          .call(KWIN_SERVICE, "/Scripting", "org.kde.kwin.Scripting", "unloadScript", "s", [
            PLUGIN_NAME,
          ])
          .catch(() => undefined);
      }
      bus.close();
      await rm(file, { force: true }).catch(() => undefined);
      this.scriptFile = null;
      return false;
    }
  }

  sendMove(x: number, y: number): void {
    if (!this.running) return;
    this.dispatchCommand({ cmd: "move", x: Math.round(x), y: Math.round(y) });
  }

  sendRestore(x: number, y: number): void {
    if (!this.running) return;
    this.dispatchCommand({ cmd: "restore", x: Math.round(x), y: Math.round(y) });
  }

  /**
   * RB67: tells the perch script which corner of her window to keep when its size next changes
   * ("top": top-right, "bottom": bottom-right). KWin then re-places her in the same tick the new
   * size lands, as the static corner helper does at home. It has its own slot, delivered before a
   * queued move, so neither drops the other.
   */
  sendAnchor(edge: "top" | "bottom"): void {
    if (!this.running) return;
    if (edge !== "top" && edge !== "bottom") return;
    const anchor: AnchorCommand = { cmd: "anchor", edge };
    if (this.waitingReply) {
      const waiting = this.waitingReply;
      this.waitingReply = null;
      clearTimeout(waiting.timer);
      waiting.resolve({ signature: "s", body: [JSON.stringify(anchor)] });
      return;
    }
    this.queuedAnchor = anchor;
  }

  sendPoll(): void {
    if (!this.running) return;
    // Never overwrite a queued move/restore/stop with a poll.
    if (this.queuedCmd) return;
    this.dispatchCommand({ cmd: "poll" });
  }

  private dispatchCommand(cmd: PendingCommand): void {
    if (this.waitingReply) {
      const waiting = this.waitingReply;
      this.waitingReply = null;
      clearTimeout(waiting.timer);
      waiting.resolve({ signature: "s", body: [JSON.stringify(cmd)] });
      return;
    }
    // Never overwrite a pending `stop` with a `move`.
    if (this.queuedCmd?.cmd === "stop") return;
    this.queuedCmd = cmd;
  }

  async stop(restoreTo?: { x: number; y: number } | null): Promise<void> {
    if (!this.started && !this.bus) return;
    this.stopping = true;
    // A corner still queued would go out ahead of the restore and end the wait for it early.
    this.queuedAnchor = null;
    const bus = this.bus;
    const file = this.scriptFile;

    if (bus && restoreTo) {
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, 120);
        timeout.unref();
        this.restoreDeliveredResolve = () => {
          clearTimeout(timeout);
          resolve();
        };
        this.dispatchCommand({
          cmd: "restore",
          x: Math.round(restoreTo.x),
          y: Math.round(restoreTo.y),
        });
      });
    }

    this.dispatchCommand({ cmd: "stop" });
    this.started = false;
    this.bus = null;
    this.scriptFile = null;
    this.queuedCmd = null;
    this.restoreDeliveredResolve = null;

    if (this.waitingReply) {
      clearTimeout(this.waitingReply.timer);
      this.waitingReply.resolve({ signature: "s", body: ['{"cmd":"stop"}'] });
      this.waitingReply = null;
    }

    if (bus) {
      await bus
        .call(KWIN_SERVICE, "/Scripting", "org.kde.kwin.Scripting", "unloadScript", "s", [
          PLUGIN_NAME,
        ])
        .catch(() => undefined);
      bus.close();
    }
    if (file) {
      await rm(file, { force: true }).catch(() => undefined);
    }
  }
}
