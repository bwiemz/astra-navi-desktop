import type { DesktopLayout, WindowDetail } from "../../desktop.ts";
import type { Control, ControlRect } from "../../hands.ts";
import type { PlatformGpuVramStatus } from "../adapter.ts";
import type { MacOsAxControlRecord, ResolvedMacOsKeyStroke } from "./types.ts";

// eslint-disable-next-line no-control-regex
export const MACOS_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** Validates JXA or native `darwin-hands` window enumeration JSON produced on macOS. */
export function parseMacOsWindowsObject(parsed: Record<string, unknown>): DesktopLayout {
  const width = typeof parsed["width"] === "number" && parsed["width"] > 0 ? parsed["width"] : 1728;
  const height = typeof parsed["height"] === "number" && parsed["height"] > 0 ? parsed["height"] : 1117;
  const rawList = Array.isArray(parsed["windows"]) ? parsed["windows"] : [];
  const windows: WindowDetail[] = [];

  for (const item of rawList) {
    if (typeof item !== "object" || item === null) continue;
    const w = item as Record<string, unknown>;
    if (
      typeof w["id"] !== "string" ||
      typeof w["title"] !== "string" ||
      typeof w["app"] !== "string" ||
      typeof w["pid"] !== "number"
    ) {
      continue;
    }
    const bounds =
      typeof w["bounds"] === "object" && w["bounds"] !== null
        ? (w["bounds"] as Record<string, unknown>)
        : null;
    const winX =
      typeof w["x"] === "number" ? w["x"] : typeof bounds?.["x"] === "number" ? bounds["x"] : 0;
    const winY =
      typeof w["y"] === "number" ? w["y"] : typeof bounds?.["y"] === "number" ? bounds["y"] : 0;
    const winW =
      typeof w["width"] === "number"
        ? w["width"]
        : typeof bounds?.["width"] === "number"
          ? bounds["width"]
          : 0;
    const winH =
      typeof w["height"] === "number"
        ? w["height"]
        : typeof bounds?.["height"] === "number"
          ? bounds["height"]
          : 0;
    if (winW <= 0 || winH <= 0) continue;
    windows.push({
      id: w["id"],
      title: w["title"].slice(0, 160),
      app: w["app"],
      pid: w["pid"],
      active: w["active"] === true || w["focused"] === true,
      minimized: w["minimized"] === true,
      fullScreen: w["fullScreen"] === true,
      dialog: w["dialog"] === true,
      ...(typeof w["order"] === "number" ? { order: w["order"] } : {}),
      x: winX,
      y: winY,
      width: winW,
      height: winH,
    });
  }
  const rawOrders = windows
    .map((win) => win.order)
    .filter((o): o is number => typeof o === "number" && Number.isFinite(o));
  if (rawOrders.length > 0) {
    // MacAccessibility.swift emits order=0 for the topmost/focused window, whereas WindowDetail.order
    // across desktopTools/KWin/X11/Hyprland expects highest = on top. Invert cleanly.
    const maxRawOrder = Math.max(...rawOrders);
    for (const win of windows) {
      if (typeof win.order === "number" && Number.isFinite(win.order)) {
        win.order = maxRawOrder - win.order;
      }
    }
  }
  const originX =
    typeof parsed["originX"] === "number" && Number.isFinite(parsed["originX"])
      ? parsed["originX"]
      : undefined;
  const originY =
    typeof parsed["originY"] === "number" && Number.isFinite(parsed["originY"])
      ? parsed["originY"]
      : undefined;
  return {
    windows,
    width,
    height,
    ...(originX !== undefined ? { originX } : {}),
    ...(originY !== undefined ? { originY } : {}),
    stackingOrderReliable: rawOrders.length > 0,
  };
}

/** Validates JXA window enumeration JSON produced on macOS. */
export function parseMacOsWindowsJson(raw: string): DesktopLayout {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { windows: [], width: 1728, height: 1117 };
  }
  return parseMacOsWindowsObject(parsed);
}

const MACOS_NATIVE_SEMANTIC_REFUSAL_RE =
  /refused|axsecuretextfield|password|sensitive|disabled|read-only|non-editable|not found|ambiguous/i;

export function isMacOsNativeRefusalError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return MACOS_NATIVE_SEMANTIC_REFUSAL_RE.test(msg);
}

export function normalizeNativeMacControlsList(raw: unknown): Control[] {
  if (!Array.isArray(raw)) return [];
  const controls: Control[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const c = item as Record<string, unknown>;
    const axRole =
      typeof c["axRole"] === "string"
        ? c["axRole"]
        : typeof c["role"] === "string"
          ? c["role"]
          : "";
    const axSubrole =
      typeof c["axSubrole"] === "string"
        ? c["axSubrole"]
        : typeof c["subrole"] === "string"
          ? c["subrole"]
          : "";
    const kind =
      typeof c["kind"] === "string"
        ? c["kind"]
        : axRole
          ? axRole.replace(/^AX/, "").toLowerCase()
          : "button";
    // Defense-in-depth O-2a security invariant: NEVER expose AXSecureTextField controls or values.
    if (isMacOsSecureTextField(axRole, axSubrole, kind)) {
      continue;
    }
    const name = typeof c["name"] === "string" ? c["name"].trim() : "";
    if (!name) continue;
    const rect = parseRect(c["rect"]);
    controls.push({
      n:
        typeof c["n"] === "number" && Number.isInteger(c["n"]) && c["n"] > 0
          ? c["n"]
          : controls.length + 1,
      kind,
      name: name.slice(0, 120),
      ...(typeof c["value"] === "string" ? { value: c["value"] } : {}),
      ...(typeof c["on"] === "boolean" ? { on: c["on"] } : {}),
      ...(typeof c["selected"] === "boolean" ? { selected: c["selected"] } : {}),
      ...(typeof c["greyed"] === "boolean" ? { greyed: c["greyed"] } : {}),
      ...(typeof c["focused"] === "boolean" ? { focused: c["focused"] } : {}),
      ...(typeof c["hidden"] === "boolean" ? { hidden: c["hidden"] } : {}),
      ...(rect ? { rect } : {}),
    });
  }
  return controls;
}

const SECURE_TEXT_FIELD_RE = /axsecuretextfield|secure[\s_-]*text|password/i;

/**
 * True when a macOS AXUIElement role, subrole, or control kind represents a secure/password
 * text field (including AppKit/Chromium `AXTextField` with `subrole === "AXSecureTextField"`).
 */
export function isMacOsSecureTextField(
  role?: unknown,
  subrole?: unknown,
  kind?: unknown,
): boolean {
  for (const field of [role, subrole, kind]) {
    if (typeof field === "string" && SECURE_TEXT_FIELD_RE.test(field)) {
      return true;
    }
  }
  return false;
}

function parseRect(raw: unknown): ControlRect | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const x = r["x"];
  const y = r["y"];
  const width = r["width"];
  const height = r["height"];
  if (
    typeof x === "number" &&
    typeof y === "number" &&
    typeof width === "number" &&
    typeof height === "number" &&
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    return {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
    };
  }
  return undefined;
}

function parseAxPath(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: number[] = [];
  for (const item of raw) {
    if (typeof item !== "number" || !Number.isInteger(item) || item < 0) return undefined;
    out.push(item);
  }
  return out;
}

/**
 * Validates macOS AXUIElement accessibility tree JSON while strictly filtering out
 * `AXSecureTextField` (both `role` and `subrole`) and preserving exact AX path/role/rect metadata.
 */
export function parseMacOsAxControlRecords(raw: string): MacOsAxControlRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const controls: MacOsAxControlRecord[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue;
    const c = item as Record<string, unknown>;
    const axRole =
      typeof c["axRole"] === "string"
        ? c["axRole"]
        : typeof c["role"] === "string"
          ? c["role"]
          : "";
    const axSubrole =
      typeof c["axSubrole"] === "string"
        ? c["axSubrole"]
        : typeof c["subrole"] === "string"
          ? c["subrole"]
          : "";
    const kind =
      typeof c["kind"] === "string"
        ? c["kind"]
        : axRole
          ? axRole.replace(/^AX/, "").toLowerCase()
          : "button";
    // O-2a P0 security invariant: NEVER expose AXSecureTextField controls or values.
    if (isMacOsSecureTextField(axRole, axSubrole, kind)) {
      continue;
    }
    const name = typeof c["name"] === "string" ? c["name"].trim() : "";
    if (!name) continue;
    const rect = parseRect(c["rect"]);
    const axPath = parseAxPath(c["axPath"] ?? c["path"]);
    const axIndex =
      typeof c["axIndex"] === "number" && Number.isInteger(c["axIndex"]) && c["axIndex"] >= 0
        ? c["axIndex"]
        : undefined;
    controls.push({
      n: typeof c["n"] === "number" && Number.isInteger(c["n"]) && c["n"] > 0 ? c["n"] : controls.length + 1,
      kind,
      name: name.slice(0, 120),
      on: c["on"] === true,
      value: typeof c["value"] === "string" ? c["value"] : "",
      focused: c["focused"] === true,
      ...(rect ? { rect } : {}),
      axRole: axRole || `AX${kind.charAt(0).toUpperCase()}${kind.slice(1)}`,
      ...(axSubrole ? { axSubrole } : {}),
      ...(axPath ? { axPath } : {}),
      ...(axIndex !== undefined ? { axIndex } : {}),
    });
  }
  return controls;
}

/** Validates macOS AXUIElement accessibility tree JSON. */
export function parseMacOsAxControlsJson(raw: string): Control[] {
  return parseMacOsAxControlRecords(raw).map((record) => ({
    n: record.n,
    kind: record.kind,
    name: record.name,
    on: record.on,
    value: record.value,
    focused: record.focused,
    ...(record.rect ? { rect: record.rect } : {}),
  }));
}

/** macOS Carbon virtual key codes for named special keys (Carbon/Events.h). */
export const MACOS_KEY_CODES: Readonly<Record<string, number>> = {
  return: 36,
  enter: 36,
  tab: 48,
  space: 49,
  backspace: 51,
  delete: 51,
  forwarddelete: 117,
  del: 117,
  escape: 53,
  esc: 53,
  left: 123,
  arrowleft: 123,
  right: 124,
  arrowright: 124,
  down: 125,
  arrowdown: 125,
  up: 126,
  arrowup: 126,
  home: 115,
  end: 119,
  pageup: 116,
  page_up: 116,
  pagedown: 121,
  page_down: 121,
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111,
};

/**
 * Parses a key combination into a safe macOS JXA key-code or single-character keystroke spec.
 * Rejects control characters (including newlines/CR/NUL) and unmapped multi-character strings.
 */
export function resolveMacOsKeyStroke(
  combo: readonly string[],
  times = 1,
): ResolvedMacOsKeyStroke {
  if (combo.length === 0) {
    throw new Error("Key combination cannot be empty.");
  }
  const modifiers: string[] = [];
  for (const part of combo.slice(0, -1)) {
    const lower = part.trim().toLowerCase();
    if (lower === "cmd" || lower === "command" || lower === "super" || lower === "meta") {
      modifiers.push("command down");
    } else if (lower === "ctrl" || lower === "control") {
      modifiers.push("control down");
    } else if (lower === "alt" || lower === "option") {
      modifiers.push("option down");
    } else if (lower === "shift") {
      modifiers.push("shift down");
    } else {
      throw new Error(`Unsupported macOS key modifier "${part}".`);
    }
  }
  const rawMain = combo[combo.length - 1] ?? "";
  if (!rawMain) {
    throw new Error("Key combination is missing a main key.");
  }
  if (MACOS_CONTROL_CHAR_RE.test(rawMain)) {
    throw new Error(
      "Control characters (including newline/CR/NUL) are forbidden in macOS keystrokes; use named keys like \"enter\", \"tab\", or \"escape\".",
    );
  }
  const repeat = Math.max(1, Math.min(20, Number.isFinite(times) ? Math.trunc(times) : 1));
  const namedKeyCode = MACOS_KEY_CODES[rawMain.trim().toLowerCase()];
  if (namedKeyCode !== undefined) {
    return { kind: "keyCode", keyCode: namedKeyCode, modifiers, repeat };
  }
  if (Array.from(rawMain).length !== 1) {
    throw new Error(`Unsupported macOS key name "${rawMain}".`);
  }
  return { kind: "keystroke", key: rawMain, modifiers, repeat };
}

/**
 * Scales normalized `[0..1]` desktop pointer coordinates against screen dimensions,
 * clamping absolute pixel coordinates if already > 1.
 */
export function scaleMacOsPointerCoords(
  x: number,
  y: number,
  screenWidth: number,
  screenHeight: number,
  originX = 0,
  originY = 0,
): { x: number; y: number; normalized: boolean } {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error("Pointer coordinates must be finite numbers.");
  }
  const safeW = Number.isFinite(screenWidth) && screenWidth > 0 ? screenWidth : 1728;
  const safeH = Number.isFinite(screenHeight) && screenHeight > 0 ? screenHeight : 1117;
  const safeOx = Number.isFinite(originX) ? originX : 0;
  const safeOy = Number.isFinite(originY) ? originY : 0;
  const normalized = x >= 0 && x <= 1 && y >= 0 && y <= 1;
  if (normalized) {
    return {
      x: Math.max(safeOx, Math.min(safeOx + safeW, Math.round(safeOx + x * safeW))),
      y: Math.max(safeOy, Math.min(safeOy + safeH, Math.round(safeOy + y * safeH))),
      normalized: true,
    };
  }
  return {
    x: Math.max(safeOx, Math.min(safeOx + safeW, Math.round(x))),
    y: Math.max(safeOy, Math.min(safeOy + safeH, Math.round(y))),
    normalized: false,
  };
}

/** Normalizes canonical `WindowAction` values ("focus", "maximize", "minimize", "close") and aliases. */
export function normalizeMacOsWindowAction(
  action: string,
): "focus" | "minimize" | "maximize" | "close" | null {
  const lower = action.trim().toLowerCase();
  if (lower === "focus" || lower === "activate" || lower === "restore") return "focus";
  if (lower === "maximize" || lower === "zoom") return "maximize";
  if (lower === "minimize") return "minimize";
  if (lower === "close") return "close";
  return null;
}

/**
 * Infers Apple Silicon unified memory budget (`source: "metal"`, ~75% Metal wired limit)
 * from `sysctl -n hw.memsize`, `vm_stat`, and `sysctl -n machdep.cpu.brand_string`.
 */
export function parseMacOsSysctlMemory(
  hwMemsizeOut: string,
  vmStatOut: string,
  brandOut: string,
): PlatformGpuVramStatus & {
  unifiedMemory: boolean;
  totalSystemBytes: number;
  chipName: string;
  estimatedBandwidthGbps: number;
} {
  const totalSystemBytes = Number(hwMemsizeOut.trim()) || 0;
  const chipName = brandOut.trim() || "Apple Silicon";
  const isAppleSilicon = /apple\s+m[1-9]/i.test(chipName) || /apple silicon/i.test(chipName);

  const pageSizeMatch = /page size of (\d+) bytes/i.exec(vmStatOut);
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 16_384;
  const pagesFree = Number(/Pages free:\s+(\d+)/i.exec(vmStatOut)?.[1] ?? "0");
  const pagesInactive = Number(/Pages inactive:\s+(\d+)/i.exec(vmStatOut)?.[1] ?? "0");
  const reclaimableBytes = (pagesFree + pagesInactive) * pageSize;

  // Apple Silicon Metal max recommended working set is ~75% of unified memory.
  const metalBudgetBytes = isAppleSilicon ? Math.round(totalSystemBytes * 0.75) : Math.round(totalSystemBytes * 0.45);
  const freeBytes = Math.min(metalBudgetBytes, Math.max(reclaimableBytes, Math.round(metalBudgetBytes * 0.65)));

  let estimatedBandwidthGbps = 120;
  if (/ultra/i.test(chipName)) estimatedBandwidthGbps = 800;
  else if (/max/i.test(chipName)) estimatedBandwidthGbps = 400;
  else if (/pro/i.test(chipName)) estimatedBandwidthGbps = 200;

  return {
    totalBytes: metalBudgetBytes,
    freeBytes,
    utilizationPercent:
      metalBudgetBytes > 0
        ? Math.max(0, Math.min(100, Math.round(((metalBudgetBytes - freeBytes) / metalBudgetBytes) * 100)))
        : 0,
    source: "metal",
    unifiedMemory: isAppleSilicon,
    totalSystemBytes,
    chipName,
    estimatedBandwidthGbps,
  };
}
