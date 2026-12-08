/* global global */
/**
 * Astra Navi Window Bridge — Optional Minimal Auditable GNOME Shell 47-50 Extension.
 *
 * Security & privacy invariants:
 * - Session-bus-only D-Bus service (`app.astranavi.WindowBridge` at `/app/astranavi/WindowBridge`).
 * - Exposes strictly three methods: `GetActiveWindow()`, `MoveCompanionWindow(x, y)`, and
 *   `SetCompanionLayer(keepAbove, skipTaskbar)`.
 * - NEVER moves, focuses, or alters any window other than Astra Navi's own companion window.
 * - Redacts password managers, secret prompts, private/incognito browsers, sign-in dialogs,
 *   and banking window titles to `"Private window"` INSIDE GNOME Shell BEFORE serializing
 *   over D-Bus.
 * - Zero network access, zero file I/O, zero subprocess execution, zero title logging.
 * - Full deterministic cleanup inside `disable()`.
 */

import Gio from "gi://Gio";
import Meta from "gi://Meta";
import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";

const BUS_NAME = "app.astranavi.WindowBridge";
const OBJECT_PATH = "/app/astranavi/WindowBridge";
const PRIVATE_WINDOW_TITLE = "Private window";
const COORD_MIN = -32768;
const COORD_MAX = 32768;

const COMPANION_APP_CLASSES = Object.freeze([
  "astra-navi-desktop",
  "astra-navi",
  "ai-chan-desktop",
  "ai-chan",
]);

const BRIDGE_IFACE_XML = `
<node>
  <interface name="app.astranavi.WindowBridge">
    <method name="GetActiveWindow">
      <arg type="s" direction="out" name="payloadJson"/>
    </method>
    <method name="MoveCompanionWindow">
      <arg type="i" direction="in" name="x"/>
      <arg type="i" direction="in" name="y"/>
      <arg type="b" direction="out" name="moved"/>
    </method>
    <method name="SetCompanionLayer">
      <arg type="b" direction="in" name="keepAbove"/>
      <arg type="b" direction="in" name="skipTaskbar"/>
      <arg type="b" direction="out" name="applied"/>
    </method>
  </interface>
</node>
`;

// Canonical privacy filter matching `src/core/privacyDefaults.ts` and `KWIN_PRIVACY_FILTER`.
const PRIVATE_APPS = Object.freeze([
  "keepass",
  "keepassxc",
  "lastpass",
  "dashlane",
  "enpass",
  "1password",
  "bitwarden",
  "nordpass",
  "protonpass",
  "proton-pass",
  "kwallet",
  "seahorse",
  "pinentry",
  "ksshaskpass",
  "gnome-keyring",
  "authenticator",
  "keyring",
  "keychain access",
  "keychainaccess",
  "com.apple.keychainaccess",
  "apple passwords",
  "com.apple.passwords",
  "keeper password manager",
  "keeperpasswordmanager",
  "keeper security",
  "polkit",
  "kscreenlocker",
  "gcr-prompter",
  "gnome-screensaver",
  "torbrowser",
  "tor-browser",
  "tor browser",
  "electrum",
  "ledger live",
  "ledger-live",
]);

const PRIVATE_APP_WORDS = Object.freeze(["passwords", "keeper", "bank", "banking", "ledger"]);

const PRIVATE_TITLE_RE =
  /private browsing|private window|incognito|inprivate|プライベート|シークレット|隐私|無痕|无痕|\bpass(?:word|phrase|wort|code)s?\b|パスワード|密码|密碼|\bsign[ -]?in\b|\blog[ -]?in\b|\b2fa\b|verification code|recovery (?:key|phrase|code)|seed phrase/i;

const BANKING_TITLE_RE =
  /\b(?:online banking|internet banking|mobile banking|net banking|netbanking|e-banking|ebanking|bank account|credit union|bank of america|wells fargo|chase online|chase bank|citibank|capital one|pnc bank|td bank|ally bank|charles schwab|american express|interactive brokers|hsbc|barclays)\b/i;

function safePercentDecodeOnce(text) {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%[0-9A-Fa-f]{2}/g, (one) => {
        try {
          return decodeURIComponent(one);
        } catch {
          return one;
        }
      });
    }
  });
}

function safePercentDecode(text) {
  let current = String(text || "");
  for (let pass = 0; pass < 64; pass += 1) {
    const next = safePercentDecodeOnce(current);
    if (next === current) break;
    current = next;
  }
  return current;
}

function isPrivateWindow(app, title) {
  const safeApp = String(app || "").trim();
  const safeTitle = String(title || "");
  const lowerApp = safeApp.toLowerCase();
  for (let i = 0; i < PRIVATE_APPS.length; i += 1) {
    if (lowerApp.includes(PRIVATE_APPS[i])) return true;
  }
  const words = safeApp
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  for (let j = 0; j < PRIVATE_APP_WORDS.length; j += 1) {
    if (words.includes(PRIVATE_APP_WORDS[j])) return true;
  }
  if (PRIVATE_TITLE_RE.test(safeTitle) || BANKING_TITLE_RE.test(safeTitle)) {
    return true;
  }
  const plain = safePercentDecode(safeTitle);
  return plain !== safeTitle && (PRIVATE_TITLE_RE.test(plain) || BANKING_TITLE_RE.test(plain));
}

function redactTitle(app, title) {
  const raw = String(title || "");
  if (isPrivateWindow(app, raw)) {
    return { title: PRIVATE_WINDOW_TITLE, isPrivate: true };
  }
  return { title: raw.slice(0, 160), isPrivate: false };
}

function clampCoord(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < COORD_MIN || rounded > COORD_MAX) return null;
  return rounded;
}

function rectFromMetaWindow(win) {
  try {
    const r = win.get_frame_rect();
    if (!r || !(r.width > 0) || !(r.height > 0)) return null;
    return {
      x: Math.round(r.x),
      y: Math.round(r.y),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  } catch {
    return null;
  }
}

function windowAppClass(win) {
  try {
    return String(win.get_wm_class_instance?.() || win.get_wm_class?.() || "");
  } catch {
    return "";
  }
}

function isCompanionWindow(win) {
  try {
    if (!win) return false;
    const wtype = win.get_window_type?.();
    if (wtype !== Meta.WindowType.NORMAL) return false;
    const cls = windowAppClass(win).trim().toLowerCase();
    if (!cls) return false;
    return COMPANION_APP_CLASSES.some((id) => cls === id || cls.endsWith(`.${id}`));
  } catch {
    return false;
  }
}

function isPerchableMetaWindow(win) {
  try {
    if (!win) return false;
    const wtype = win.get_window_type?.();
    return wtype === Meta.WindowType.NORMAL || wtype === Meta.WindowType.DIALOG;
  } catch {
    return false;
  }
}

function listAllMetaWindows() {
  try {
    const actors = global.get_window_actors?.() || [];
    const out = [];
    for (let i = 0; i < actors.length; i += 1) {
      const w = actors[i]?.meta_window;
      if (w) out.push(w);
    }
    return out;
  } catch {
    return [];
  }
}

function findCompanionWindow() {
  const all = listAllMetaWindows();
  for (let i = 0; i < all.length; i += 1) {
    if (isCompanionWindow(all[i])) return all[i];
  }
  return null;
}

function selectActiveTargetWindow() {
  try {
    const focused = global.display?.get_focus_window?.() ?? null;
    if (focused && !isCompanionWindow(focused) && isPerchableMetaWindow(focused)) {
      return focused;
    }
    const all = listAllMetaWindows();
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const candidate = all[i];
      if (
        candidate &&
        !candidate.minimized &&
        !isCompanionWindow(candidate) &&
        isPerchableMetaWindow(candidate)
      ) {
        return candidate;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function readDisplays() {
  const displays = [];
  try {
    const display = global.display;
    const n = display?.get_n_monitors?.() ?? 0;
    const primaryIdx = display?.get_primary_monitor?.() ?? 0;
    const activeWorkspace = global.workspace_manager?.get_active_workspace?.() ?? null;
    for (let i = 0; i < n; i += 1) {
      const geo = display.get_monitor_geometry(i);
      if (!geo || !(geo.width > 0) || !(geo.height > 0)) continue;
      const bounds = {
        x: Math.round(geo.x),
        y: Math.round(geo.y),
        width: Math.round(geo.width),
        height: Math.round(geo.height),
      };
      let workArea = bounds;
      try {
        const wa = activeWorkspace?.get_work_area_for_monitor?.(i);
        if (wa && wa.width > 0 && wa.height > 0) {
          workArea = {
            x: Math.round(wa.x),
            y: Math.round(wa.y),
            width: Math.round(wa.width),
            height: Math.round(wa.height),
          };
        }
      } catch {
        workArea = bounds;
      }
      const rawScale = display.get_monitor_scale?.(i);
      const scaleFactor = typeof rawScale === "number" && rawScale > 0 ? rawScale : 1;
      displays.push({
        id: `monitor-${i}`,
        workArea,
        bounds,
        scaleFactor,
        primary: i === primaryIdx,
      });
    }
  } catch {
    // Return empty array so bridge falls back safely.
  }
  return displays;
}

function readCursor() {
  try {
    const ptr = global.get_pointer?.();
    if (Array.isArray(ptr) && typeof ptr[0] === "number" && typeof ptr[1] === "number") {
      return { x: Math.round(ptr[0]), y: Math.round(ptr[1]) };
    }
  } catch {
    // Ignore pointer query failure.
  }
  return null;
}

function describeActiveWindow(win) {
  if (!win) return null;
  try {
    const rect = rectFromMetaWindow(win);
    if (!rect) return null;
    const app = windowAppClass(win);
    const rawTitle = String(win.get_title?.() || "");
    const redacted = redactTitle(app, rawTitle);
    const maximizedHorz = Boolean(win.maximized_horizontally);
    const maximizedVert = Boolean(win.maximized_vertically);
    const monitorIdx = typeof win.get_monitor === "function" ? win.get_monitor() : -1;
    return {
      id: String(win.get_id?.() ?? "gnome-active"),
      app,
      title: redacted.title,
      privateInCompositor: redacted.isPrivate,
      pid: typeof win.get_pid === "function" ? win.get_pid() : -1,
      fullScreen: Boolean(win.is_fullscreen?.()),
      minimized: Boolean(win.minimized),
      maximized: maximizedHorz && maximizedVert,
      dialog: win.get_window_type?.() === Meta.WindowType.DIALOG,
      normalWindow: win.get_window_type?.() === Meta.WindowType.NORMAL,
      displayId: monitorIdx >= 0 ? `monitor-${monitorIdx}` : null,
      rect,
    };
  } catch {
    return null;
  }
}

class WindowBridgeService {
  constructor() {
    this._layeredCompanion = null;
  }

  GetActiveWindow() {
    const companion = findCompanionWindow();
    const companionRect = companion ? rectFromMetaWindow(companion) : null;
    const active = describeActiveWindow(selectActiveTargetWindow());
    const displays = readDisplays();
    let maxX = 0;
    let maxY = 0;
    for (let i = 0; i < displays.length; i += 1) {
      const b = displays[i].bounds;
      maxX = Math.max(maxX, b.x + b.width);
      maxY = Math.max(maxY, b.y + b.height);
    }
    const grabOp = global.display?.get_grab_op?.() ?? Meta.GrabOp.NONE;
    const userDragging = grabOp !== Meta.GrabOp.NONE;

    return JSON.stringify({
      active,
      companionRect,
      cursor: readCursor(),
      displays,
      desktopSize: {
        width: maxX > 0 ? maxX : 1920,
        height: maxY > 0 ? maxY : 1080,
      },
      userDragging,
    });
  }

  MoveCompanionWindow(x, y) {
    const nx = clampCoord(x);
    const ny = clampCoord(y);
    if (nx === null || ny === null) return false;
    const grabOp = global.display?.get_grab_op?.() ?? Meta.GrabOp.NONE;
    if (grabOp !== Meta.GrabOp.NONE) return false;
    const companion = findCompanionWindow();
    if (!companion) return false;
    try {
      companion.move_frame(false, nx, ny);
      return true;
    } catch {
      return false;
    }
  }

  SetCompanionLayer(keepAbove, skipTaskbar) {
    const companion = findCompanionWindow();
    if (!companion) return false;
    try {
      if (keepAbove) {
        companion.make_above?.();
        companion.stick?.();
        this._layeredCompanion = companion;
      } else {
        companion.unmake_above?.();
        companion.unstick?.();
        this._layeredCompanion = null;
      }
      if (typeof companion.set_skip_taskbar === "function") {
        companion.set_skip_taskbar(Boolean(skipTaskbar));
      }
      return true;
    } catch {
      return false;
    }
  }

  cleanup() {
    if (this._layeredCompanion) {
      try {
        this._layeredCompanion.unmake_above?.();
        this._layeredCompanion.unstick?.();
      } catch {
        // Companion window may already be closed.
      }
      this._layeredCompanion = null;
    }
  }
}

export default class AstraNaviWindowBridgeExtension extends Extension {
  enable() {
    this._service = new WindowBridgeService();
    this._dbusExported = Gio.DBusExportedObject.wrapJSObject(BRIDGE_IFACE_XML, this._service);
    this._dbusExported.export(Gio.DBus.session, OBJECT_PATH);
    this._busNameId = Gio.bus_own_name(
      Gio.BusType.SESSION,
      BUS_NAME,
      Gio.BusNameOwnerFlags.NONE,
      null,
      null,
      null,
    );
  }

  disable() {
    if (this._service) {
      this._service.cleanup();
      this._service = null;
    }
    if (this._dbusExported) {
      try {
        this._dbusExported.unexport();
      } catch {
        // Ignore if already unexported.
      }
      this._dbusExported = null;
    }
    if (this._busNameId) {
      Gio.bus_unown_name(this._busNameId);
      this._busNameId = 0;
    }
  }
}
