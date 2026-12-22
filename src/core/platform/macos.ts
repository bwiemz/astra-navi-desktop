import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { posix } from "node:path";
import { promisify } from "node:util";
import {
  assertAntiCheatBoundary,
  findProtectedGameTarget,
  type AntiCheatBoundaryGuard,
} from "../antiCheatGuard.ts";
import type { DesktopLayout, MediaAction, NowPlaying, WindowAction, WindowDetail } from "../desktop.ts";
import type { Control, ControlList, ControlRect } from "../hands.ts";
import type { MonitorChild } from "../notices.ts";
import { resolveBundledRoot } from "../paths.ts";
import type { EarsProcess } from "../shipEars.ts";
import type { PlatformAdapter, PlatformAudioStream, PlatformGpuVramStatus } from "./adapter.ts";
import {
  NativeSubstrateSupervisor,
  resolveNativeDarwinHandsBinary,
  scrubNativeHelperEnv,
  validateNativeBinaryPath,
  type NativeCursorAndWindowResult,
  type NativeMediaStateResult,
  type NativeSubstrateAdapterConfig,
  type NativeSubstrateProbe,
} from "./nativeSubstrate.ts";
import { matchControlExact } from "./safety.ts";

const execFileAsync = promisify(execFile);

export type MacOsCommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<{ stdout: string; stderr: string }>;

export type MacOsSpawnCommand = (
  command: string,
  args: readonly string[],
  options?: { env?: NodeJS.ProcessEnv },
) => ChildProcess;

export interface MacOsAdapterOptions {
  runCommand?: MacOsCommandRunner;
  spawnCommand?: MacOsSpawnCommand;
  antiCheatGuard?: AntiCheatBoundaryGuard;
  nativeSubstrate?: NativeSubstrateSupervisor | NativeSubstrateAdapterConfig;
  env?: NodeJS.ProcessEnv;
  darwinHandsBinaryPath?: string | null;
  appRoot?: string;
  checkFileExists?: (path: string) => boolean;
  validateBinaryPath?: MacOsAudioCaptureResolveDeps["validateBinaryPath"];
  resolvePathExecutable?: MacOsAudioCaptureResolveDeps["resolvePathExecutable"];
  allowedBinaryRoots?: readonly string[];
}

const KNOWN_MAC_GAME_APPS = [
  "minecraft",
  "steam_osx",
  "cyberpunk",
  "baldur",
  "elden",
  "factorio",
  "hollow knight",
  "roblox",
  "genshin",
  "blender",
  "unity",
  "unreal",
];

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

function isMacOsNativeRefusalError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return MACOS_NATIVE_SEMANTIC_REFUSAL_RE.test(msg);
}

function normalizeNativeMacControlsList(raw: unknown): Control[] {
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

export interface MacOsAxControlRecord extends Control {
  axRole: string;
  axSubrole?: string;
  axPath?: number[];
  axIndex?: number;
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

export type ResolvedMacOsKeyStroke =
  | { kind: "keyCode"; keyCode: number; modifiers: string[]; repeat: number }
  | { kind: "keystroke"; key: string; modifiers: string[]; repeat: number };

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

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
  if (CONTROL_CHAR_RE.test(rawMain)) {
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

/** Parses macOS `system_profiler SPAudioDataType -json` output into audio stream metadata. */
export function parseCoreAudioDevices(rawJson: string): PlatformAudioStream[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    return [];
  }
  const sections = Array.isArray(parsed["SPAudioDataType"]) ? parsed["SPAudioDataType"] : [];
  const streams: PlatformAudioStream[] = [];
  for (const sec of sections) {
    if (typeof sec !== "object" || sec === null) continue;
    const items = Array.isArray((sec as Record<string, unknown>)["_items"])
      ? ((sec as Record<string, unknown>)["_items"] as unknown[])
      : [];
    for (const item of items) {
      if (typeof item !== "object" || item === null) continue;
      const dev = item as Record<string, unknown>;
      const name = typeof dev["_name"] === "string" ? dev["_name"].trim() : "";
      if (!name) continue;
      streams.push({
        id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        app: typeof dev["coreaudio_device_manufacturer"] === "string" ? dev["coreaudio_device_manufacturer"] : "CoreAudio",
        mediaName: name,
      });
    }
  }
  return streams;
}

export const MACOS_CAPTURE_MIN_RATE = 8_000;
export const MACOS_CAPTURE_MAX_RATE = 48_000;
export const MACOS_CAPTURE_DEFAULT_RATE = 16_000;
export const MACOS_CAPTURE_MIN_CHANNELS = 1;
export const MACOS_CAPTURE_MAX_CHANNELS = 2;
export const MACOS_CAPTURE_DEFAULT_CHANNELS = 1;

export type MacOsAudioCaptureSource = "mic" | "system";
export type MacOsAudioCaptureFormat = "s16le" | "f32le";
export type MacOsAudioCaptureBackend = "darwin-hands" | "rec" | "sox" | "ffmpeg";

export interface MacOsAudioCaptureOptions {
  rate?: number;
  channels?: number;
  format?: MacOsAudioCaptureFormat;
  /** Optional AVFoundation audio input index or device name used only for the `ffmpeg` fallback. */
  avfoundationInput?: string;
  /** Additional PIDs (e.g. Electron audio/TTS worker PIDs) to exclude from macOS CoreAudio Process Tap. */
  excludePids?: readonly number[];
  /** Exclude the current host process (`process.pid`) on system audio capture (default `true`). */
  excludeSelfPid?: boolean;
}

export interface MacOsAudioCapturePlan {
  backend: MacOsAudioCaptureBackend;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  source: MacOsAudioCaptureSource;
  rate: number;
  channels: number;
  format: MacOsAudioCaptureFormat;
  excludePids?: number[];
}

export interface MacOsAudioCaptureResolveDeps {
  /** Explicit `darwin-hands` binary path; pass `null` to skip native lookup and test fallbacks. */
  darwinHandsBinaryPath?: string | null;
  appRoot?: string;
  env?: NodeJS.ProcessEnv;
  checkExists?: (path: string) => boolean;
  validateBinaryPath?: (
    binaryPath: string,
  ) => { ok: true; resolvedPath: string } | { ok: false; reason: string };
  resolvePathExecutable?: (name: string, env: NodeJS.ProcessEnv) => string | null;
  allowedBinaryRoots?: readonly string[];
  selfPid?: number;
}

const AVFOUNDATION_INPUT_RE = /^[A-Za-z0-9_.\s-]{1,64}$/;

/** Clamps macOS capture sample rate into `[8000..48000]` Hz (default `16000`). */
export function clampMacOsCaptureRate(rate?: number): number {
  if (typeof rate !== "number" || !Number.isFinite(rate)) {
    return MACOS_CAPTURE_DEFAULT_RATE;
  }
  return Math.max(MACOS_CAPTURE_MIN_RATE, Math.min(MACOS_CAPTURE_MAX_RATE, Math.round(rate)));
}

/** Clamps macOS capture channel count into `[1..2]` (default `1`). */
export function clampMacOsCaptureChannels(channels?: number): number {
  if (typeof channels !== "number" || !Number.isFinite(channels)) {
    return MACOS_CAPTURE_DEFAULT_CHANNELS;
  }
  return Math.max(
    MACOS_CAPTURE_MIN_CHANNELS,
    Math.min(MACOS_CAPTURE_MAX_CHANNELS, Math.round(channels)),
  );
}

/**
 * Normalizes a requested audio capture source onto `"system"` or `"mic"`.
 * Maps Linux/PipeWire defaults (`"@DEFAULT_MONITOR@"`, `"default"`) to `"system"` and
 * `"@DEFAULT_SOURCE@"` / `"microphone"` to `"mic"`, rejecting control chars and flag injection.
 */
export function normalizeMacOsCaptureSource(source?: string): MacOsAudioCaptureSource {
  if (source === undefined) return "system";
  if (CONTROL_CHAR_RE.test(source)) {
    throw new Error("Audio capture source must not contain control characters.");
  }
  const trimmed = source.trim();
  if (!trimmed) return "system";
  if (trimmed.startsWith("-")) {
    throw new Error(`Refused flag-like audio capture source "${trimmed}".`);
  }
  const lower = trimmed.toLowerCase();
  if (
    lower === "system" ||
    lower === "loopback" ||
    lower === "@default_monitor@" ||
    lower === "default" ||
    lower === "monitor" ||
    lower === "desktop"
  ) {
    return "system";
  }
  if (
    lower === "mic" ||
    lower === "microphone" ||
    lower === "input" ||
    lower === "@default_source@" ||
    lower === "default-mic"
  ) {
    return "mic";
  }
  throw new Error(
    `Unsupported macOS audio capture source "${trimmed}". Expected "mic" or "system".`,
  );
}

function validateAvfoundationInput(input?: string): string {
  if (input === undefined) return "0";
  if (CONTROL_CHAR_RE.test(input)) {
    throw new Error("AVFoundation input identifier must not contain control characters.");
  }
  const trimmed = input.trim();
  if (!trimmed) return "0";
  if (trimmed.startsWith("-") || !AVFOUNDATION_INPUT_RE.test(trimmed)) {
    throw new Error(`Invalid AVFoundation audio input identifier "${trimmed}".`);
  }
  return trimmed;
}

/**
 * Searches absolute directories in POSIX `PATH` for an executable binary.
 * Ignores relative PATH entries (such as `.`) and refuses traversal or non-executable files.
 */
export function findExecutableOnMacOsPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  checkExists?: (path: string) => boolean,
): string | null {
  if (!name || CONTROL_CHAR_RE.test(name) || name.includes("/") || name.includes("\\")) {
    return null;
  }
  const rawPath = env["PATH"] ?? "";
  if (!rawPath) return null;
  for (const rawDir of rawPath.split(":")) {
    const dir = rawDir.trim();
    if (!dir || !dir.startsWith("/") || dir.split("/").includes("..")) {
      continue;
    }
    // A macOS path, joined the POSIX way whatever system makes the plan: the bare `join` is
    // this machine's, and on Windows named `\opt\homebrew\bin\rec`.
    const candidate = posix.join(dir, name);
    if (checkExists) {
      if (checkExists(candidate)) return candidate;
      continue;
    }
    try {
      const st = lstatSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0 && (st.mode & 0o002) === 0) {
        return candidate;
      }
      // Allow Homebrew/system symlinked CLI wrappers (e.g. /opt/homebrew/bin/ffmpeg -> ../Cellar/...)
      // as long as the resolved target exists; native darwin-hands still uses strict rejectSymlinks.
      if (st.isSymbolicLink() && existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // candidate absent
    }
  }
  return null;
}

/**
 * Resolves the macOS CoreAudio capture command plan:
 * 1. Native `darwin-hands capture-audio` binary (strictly validated with `validateNativeBinaryPath`)
 * 2. Fallback `rec` (SoX) on `PATH`
 * 3. Fallback `sox` on `PATH`
 * 4. Fallback `ffmpeg -f avfoundation` on `PATH`
 *
 * Scrubs `DYLD_*` / `LD_*` loader variables from the child environment and NEVER invokes Linux `parec`.
 */
export function resolveMacOsAudioCapturePlan(
  source?: string,
  options: MacOsAudioCaptureOptions = {},
  deps: MacOsAudioCaptureResolveDeps = {},
): MacOsAudioCapturePlan {
  const normalizedSource = normalizeMacOsCaptureSource(source);
  const rate = clampMacOsCaptureRate(options.rate);
  const channels = clampMacOsCaptureChannels(options.channels);
  const format: MacOsAudioCaptureFormat = options.format === "f32le" ? "f32le" : "s16le";
  const baseEnv = deps.env ?? process.env;
  const cleanEnv = scrubNativeHelperEnv(baseEnv);

  const checkExists = deps.checkExists ?? existsSync;
  const validateBinary =
    deps.validateBinaryPath ??
    ((binPath: string) =>
      validateNativeBinaryPath(binPath, {
        // The file is looked at on this machine's disk (`checkDisk`), so it is judged by this
        // machine's rules: on a Mac, macOS's. Judged by macOS's elsewhere, a Windows path was
        // "not absolute", and a Windows file, which keeps no POSIX modes and reads as 0o666,
        // would have been refused as world-writable.
        platform: process.platform,
        checkDisk: true,
        rejectSymlinks: true,
        ...(deps.allowedBinaryRoots ? { allowedRoots: deps.allowedBinaryRoots } : {}),
      }));

  let nativeRejectReason: string | null = null;
  let candidateNative: string | null = null;
  if (deps.darwinHandsBinaryPath !== null) {
    if (typeof deps.darwinHandsBinaryPath === "string" && deps.darwinHandsBinaryPath.trim()) {
      candidateNative = deps.darwinHandsBinaryPath.trim();
    } else {
      const root = deps.appRoot ?? resolveBundledRoot(process.cwd());
      const envOverride = baseEnv["ASTRA_NAVI_DARWIN_HANDS_BIN"];
      candidateNative = resolveNativeDarwinHandsBinary(root, envOverride, checkExists);
    }
  }

  if (candidateNative) {
    const validation = validateBinary(candidateNative);
    if (validation.ok) {
      const seenExcludePids = new Set<number>();
      const effectiveExcludePids: number[] = [];
      const addExcludePid = (pid: number | undefined): void => {
        if (
          typeof pid === "number" &&
          Number.isInteger(pid) &&
          pid > 0 &&
          pid <= 0x7fffffff &&
          !seenExcludePids.has(pid)
        ) {
          seenExcludePids.add(pid);
          effectiveExcludePids.push(pid);
        }
      };
      const includeSelf =
        options.excludeSelfPid !== undefined
          ? options.excludeSelfPid
          : normalizedSource === "system";
      if (includeSelf) {
        addExcludePid(deps.selfPid ?? process.pid);
      }
      if (options.excludePids) {
        for (const pid of options.excludePids) {
          addExcludePid(pid);
        }
      }

      const args = [
        "capture-audio",
        "--rate",
        String(rate),
        "--channels",
        String(channels),
        "--source",
        normalizedSource,
        ...(format !== "s16le" ? ["--format", format] : []),
        ...effectiveExcludePids.flatMap((pid) => ["--exclude-pid", String(pid)]),
      ];
      return {
        backend: "darwin-hands",
        command: validation.resolvedPath,
        args,
        env: cleanEnv,
        source: normalizedSource,
        rate,
        channels,
        format,
        ...(effectiveExcludePids.length > 0 ? { excludePids: effectiveExcludePids } : {}),
      };
    }
    nativeRejectReason = validation.reason;
  }

  const findOnPath =
    deps.resolvePathExecutable ??
    ((name: string, env: NodeJS.ProcessEnv) =>
      findExecutableOnMacOsPath(name, env, deps.checkExists));

  const soxSampleFlags =
    format === "f32le"
      ? ["-b", "32", "-e", "floating-point"]
      : ["-b", "16", "-e", "signed-integer"];

  const recBin = findOnPath("rec", cleanEnv);
  if (recBin) {
    return {
      backend: "rec",
      command: recBin,
      args: [
        "-q",
        "-t",
        "raw",
        ...soxSampleFlags,
        "-L",
        "-r",
        String(rate),
        "-c",
        String(channels),
        "-",
      ],
      env: cleanEnv,
      source: normalizedSource,
      rate,
      channels,
      format,
    };
  }

  const soxBin = findOnPath("sox", cleanEnv);
  if (soxBin) {
    return {
      backend: "sox",
      command: soxBin,
      args: [
        "-q",
        "-d",
        "-t",
        "raw",
        ...soxSampleFlags,
        "-L",
        "-r",
        String(rate),
        "-c",
        String(channels),
        "-",
      ],
      env: cleanEnv,
      source: normalizedSource,
      rate,
      channels,
      format,
    };
  }

  const ffmpegBin = findOnPath("ffmpeg", cleanEnv);
  if (ffmpegBin) {
    const avInput = validateAvfoundationInput(options.avfoundationInput);
    return {
      backend: "ffmpeg",
      command: ffmpegBin,
      args: [
        "-nostdin",
        "-loglevel",
        "error",
        "-f",
        "avfoundation",
        "-i",
        `:${avInput}`,
        "-ac",
        String(channels),
        "-ar",
        String(rate),
        "-f",
        format,
        "pipe:1",
      ],
      env: cleanEnv,
      source: normalizedSource,
      rate,
      channels,
      format,
    };
  }

  const rejectNote = nativeRejectReason ? ` (native binary rejected: ${nativeRejectReason})` : "";
  throw new Error(
    `macOS CoreAudio capture is unavailable: native darwin-hands binary was not found${rejectNote} and no fallback recorder ("rec", "sox", or "ffmpeg") is installed on PATH. Build hands/darwin-hands-native ("swift build -c release") or install SoX ("brew install sox") or FFmpeg ("brew install ffmpeg").`,
  );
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

async function defaultRun(
  command: string,
  args: readonly string[],
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(command, [...args], {
    timeout: 8_000,
    encoding: "utf8",
  });
  return { stdout, stderr };
}

const MACOS_WINDOW_ACT_JXA = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const se = Application("System Events");
  const procs = se.applicationProcesses.whose({ unixId: req.pid })();
  const proc = procs && procs.length > 0 ? procs[0] : null;
  if (!proc) return JSON.stringify(false);
  const wins = proc.windows();
  let targetWin = null;
  if (req.title && wins.length > 0) {
    for (const w of wins) {
      try {
        if (String(w.name() || "") === req.title) { targetWin = w; break; }
      } catch {}
    }
  }
  if (!targetWin && wins.length > 0) targetWin = wins[0];
  if (req.action === "focus") {
    if (targetWin) {
      try {
        const minAttr = targetWin.attributes.byName("AXMinimized");
        if (minAttr && minAttr.value()) minAttr.value = false;
      } catch {}
      try { targetWin.actions.byName("AXRaise").perform(); } catch {}
    }
    proc.frontmost = true;
    return JSON.stringify(true);
  }
  if (req.action === "maximize") {
    if (!targetWin) return JSON.stringify(false);
    try {
      const minAttr = targetWin.attributes.byName("AXMinimized");
      if (minAttr && minAttr.value()) minAttr.value = false;
    } catch {}
    proc.frontmost = true;
    let zoomed = false;
    try {
      const zoomBtn = targetWin.attributes.byName("AXZoomButton").value();
      if (zoomBtn) {
        zoomBtn.actions.byName("AXPress").perform();
        zoomed = true;
      }
    } catch {}
    if (!zoomed) {
      try {
        const finder = Application("Finder");
        const bounds = finder.desktop.window.bounds();
        const x = Number(bounds[0]) || 0;
        const y = Number(bounds[1]) || 0;
        const w = (Number(bounds[2]) || 1728) - x;
        const h = (Number(bounds[3]) || 1117) - y;
        targetWin.position = [x, y];
        targetWin.size = [w, h];
        zoomed = true;
      } catch {}
    }
    return JSON.stringify(zoomed);
  }
  if (req.action === "minimize") {
    if (!targetWin) return JSON.stringify(false);
    targetWin.attributes.byName("AXMinimized").value = true;
    return JSON.stringify(true);
  }
  if (req.action === "close") {
    if (!targetWin) return JSON.stringify(false);
    try {
      const closeBtn = targetWin.attributes.byName("AXCloseButton").value();
      if (closeBtn) {
        closeBtn.actions.byName("AXPress").perform();
        return JSON.stringify(true);
      }
    } catch {}
    try {
      targetWin.actions.byName("AXClose").perform();
      return JSON.stringify(true);
    } catch {
      return JSON.stringify(false);
    }
  }
  return JSON.stringify(false);
}
`.trim();

const MACOS_CONTROLS_JXA = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const se = Application("System Events");
  const procs = se.applicationProcesses.whose({ unixId: req.pid })();
  const proc = procs && procs.length > 0 ? procs[0] : null;
  const out = [];
  if (!proc) return JSON.stringify(out);
  const wins = proc.windows();
  if (!wins || wins.length === 0) return JSON.stringify(out);
  let targetWin = null;
  if (req.title) {
    for (const w of wins) {
      try {
        if (String(w.name() || "") === req.title) { targetWin = w; break; }
      } catch {}
    }
  }
  if (!targetWin) targetWin = wins[0];

  const ALLOWED_ROLES = {
    AXButton: true,
    AXTextField: true,
    AXTextArea: true,
    AXComboBox: true,
    AXSearchField: true,
    AXCheckBox: true,
    AXRadioButton: true,
    AXPopUpButton: true,
    AXMenuButton: true,
  };
  const SECURE_RE = /axsecuretextfield|secure[\\s_-]*text|password/i;

  function readRoleAndSubrole(el) {
    let role = "";
    let subrole = "";
    try { role = String(el.role() || ""); } catch {}
    try { subrole = String(el.subrole() || ""); } catch {}
    if (!subrole) {
      try { subrole = String(el.attributes.byName("AXSubrole").value() || ""); } catch {}
    }
    return { role, subrole };
  }

  function readRect(el) {
    try {
      const pos = el.position();
      const sz = el.size();
      if (pos && sz && sz[0] > 0 && sz[1] > 0) {
        return { x: Number(pos[0]), y: Number(pos[1]), width: Number(sz[0]), height: Number(sz[1]) };
      }
    } catch {}
    return undefined;
  }

  function pushIfAllowed(el, axPath, axIndex) {
    const { role, subrole } = readRoleAndSubrole(el);
    // O-2a P0 security invariant: check role & subrole BEFORE ever reading el.value().
    if (role === "AXSecureTextField" || subrole === "AXSecureTextField" || SECURE_RE.test(role) || SECURE_RE.test(subrole)) {
      return;
    }
    if (!ALLOWED_ROLES[role]) return;
    let name = "";
    try { name = String(el.title() || el.description() || el.name() || "").trim(); } catch {}
    if (!name) return;
    let rawVal = "";
    let on = false;
    try {
      const v = el.value();
      on = Boolean(v);
      rawVal = v === null || v === undefined ? "" : String(v);
    } catch {}
    let focused = false;
    try { focused = Boolean(el.focused()); } catch {}
    const rect = readRect(el);
    const entry = {
      n: out.length + 1,
      kind: role.replace(/^AX/, "").toLowerCase(),
      axRole: role,
      axSubrole: subrole,
      name,
      on,
      value: rawVal,
      focused,
    };
    if (rect) entry.rect = rect;
    if (axPath) entry.axPath = axPath;
    if (typeof axIndex === "number") entry.axIndex = axIndex;
    out.push(entry);
  }

  let visited = 0;
  function walk(node, path, depth) {
    if (out.length >= 80 || depth > 24 || visited >= 2000) return;
    let children = [];
    try { children = node.uiElements(); } catch { return; }
    for (let i = 0; i < children.length; i++) {
      if (out.length >= 80 || visited >= 2000) return;
      visited += 1;
      const child = children[i];
      const nextPath = path.concat([i]);
      pushIfAllowed(child, nextPath, undefined);
      walk(child, nextPath, depth + 1);
    }
  }

  walk(targetWin, [], 0);
  if (out.length === 0) {
    let flat = [];
    try { flat = targetWin.entireContents(); } catch { flat = []; }
    for (let i = 0; i < flat.length && out.length < 80; i++) {
      pushIfAllowed(flat[i], undefined, i);
    }
  }
  return JSON.stringify(out);
}
`.trim();

const MACOS_ACT_CONTROL_JXA = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const se = Application("System Events");
  const procs = se.applicationProcesses.whose({ unixId: req.pid })();
  const proc = procs && procs.length > 0 ? procs[0] : null;
  if (!proc) return JSON.stringify({ ok: false, error: "Target macOS process not found." });
  const wins = proc.windows();
  if (!wins || wins.length === 0) return JSON.stringify({ ok: false, error: "Target macOS window not found." });
  let targetWin = null;
  if (req.windowTitle) {
    for (const w of wins) {
      try {
        if (String(w.name() || "") === req.windowTitle) { targetWin = w; break; }
      } catch {}
    }
  }
  if (!targetWin) targetWin = wins[0];

  const SECURE_RE = /axsecuretextfield|secure[\\s_-]*text|password/i;
  const EDITABLE_ROLES = { AXTextField: true, AXTextArea: true, AXComboBox: true, AXSearchField: true };

  function inspect(el) {
    let role = "";
    let subrole = "";
    let name = "";
    try { role = String(el.role() || ""); } catch {}
    try { subrole = String(el.subrole() || ""); } catch {}
    if (!subrole) {
      try { subrole = String(el.attributes.byName("AXSubrole").value() || ""); } catch {}
    }
    try { name = String(el.title() || el.description() || el.name() || "").trim(); } catch {}
    return { role, subrole, name };
  }

  function isSecure(info) {
    return (
      info.role === "AXSecureTextField" ||
      info.subrole === "AXSecureTextField" ||
      SECURE_RE.test(info.role) ||
      SECURE_RE.test(info.subrole)
    );
  }

  function matchesExpected(info) {
    if (isSecure(info)) return false;
    if (req.expectedRole && info.role && info.role !== req.expectedRole) return false;
    if (req.expectedName && info.name.toLowerCase() !== String(req.expectedName).trim().toLowerCase()) return false;
    return true;
  }

  let candidate = null;
  if (Array.isArray(req.axPath) && req.axPath.length > 0) {
    try {
      let cur = targetWin;
      for (const idx of req.axPath) {
        const children = cur.uiElements();
        if (!children || idx < 0 || idx >= children.length) { cur = null; break; }
        cur = children[idx];
      }
      candidate = cur;
    } catch {
      candidate = null;
    }
  } else if (typeof req.axIndex === "number" && req.axIndex >= 0) {
    try {
      const flat = targetWin.entireContents();
      candidate = flat[req.axIndex] || null;
    } catch {
      candidate = null;
    }
  }

  if (candidate) {
    const info = inspect(candidate);
    if (isSecure(info)) {
      return JSON.stringify({ ok: false, error: "Refused AXSecureTextField control." });
    }
    if (!matchesExpected(info)) {
      candidate = null;
    }
  }

  if (!candidate) {
    const matched = [];
    let flat = [];
    try { flat = targetWin.entireContents(); } catch { flat = []; }
    for (const el of flat) {
      const info = inspect(el);
      if (isSecure(info)) {
        if (req.expectedName && info.name.toLowerCase() === String(req.expectedName).trim().toLowerCase()) {
          return JSON.stringify({ ok: false, error: "Refused AXSecureTextField control." });
        }
        continue;
      }
      if (matchesExpected(info)) matched.push(el);
      if (matched.length > 1) break;
    }
    if (matched.length === 1) {
      candidate = matched[0];
    } else if (matched.length > 1) {
      return JSON.stringify({ ok: false, error: "Ambiguous macOS AXUIElement match after verification." });
    } else {
      return JSON.stringify({ ok: false, error: "macOS AXUIElement control no longer matches expected path, role, and title." });
    }
  }

  const finalInfo = inspect(candidate);
  if (isSecure(finalInfo)) {
    return JSON.stringify({ ok: false, error: "Refused AXSecureTextField control." });
  }
  if (req.action === "fill") {
    if (finalInfo.role && !EDITABLE_ROLES[finalInfo.role]) {
      return JSON.stringify({ ok: false, error: "Refused fill on non-text macOS AXUIElement role: " + finalInfo.role });
    }
    candidate.focused = true;
    candidate.value = String(req.text || "");
    return JSON.stringify({ ok: true });
  }
  try {
    candidate.actions.byName("AXPress").perform();
  } catch {
    candidate.click();
  }
  return JSON.stringify({ ok: true });
}
`.trim();

const MACOS_POINTER_JXA = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  ObjC.import("ApplicationServices");
  let px = req.x;
  let py = req.y;
  if (
    (typeof px !== "number" || !Number.isFinite(px) || typeof py !== "number" || !Number.isFinite(py)) &&
    typeof req.normX === "number" &&
    typeof req.normY === "number"
  ) {
    try {
      const bounds = $.CGDisplayBounds($.CGMainDisplayID());
      const bw = Number(bounds.size.width);
      const bh = Number(bounds.size.height);
      const ox = Number(bounds.origin.x) || 0;
      const oy = Number(bounds.origin.y) || 0;
      if (bw > 0 && bh > 0) {
        px = Math.round(ox + req.normX * bw);
        py = Math.round(oy + req.normY * bh);
      }
    } catch {}
  }
  const pt = { x: px, y: py };
  const move = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, $.kCGMouseButtonLeft);
  $.CGEventPost($.kCGHIDEventTap, move);
  if (req.button && req.clicks > 0) {
    const downType =
      req.button === "right"
        ? $.kCGEventRightMouseDown
        : req.button === "middle"
          ? $.kCGEventOtherMouseDown
          : $.kCGEventLeftMouseDown;
    const upType =
      req.button === "right"
        ? $.kCGEventRightMouseUp
        : req.button === "middle"
          ? $.kCGEventOtherMouseUp
          : $.kCGEventLeftMouseUp;
    const btn =
      req.button === "right"
        ? $.kCGMouseButtonRight
        : req.button === "middle"
          ? $.kCGMouseButtonCenter
          : $.kCGMouseButtonLeft;
    for (let i = 0; i < req.clicks; i++) {
      const down = $.CGEventCreateMouseEvent(null, downType, pt, btn);
      const up = $.CGEventCreateMouseEvent(null, upType, pt, btn);
      $.CGEventSetIntegerValueField(down, $.kCGMouseEventClickState, i + 1);
      $.CGEventSetIntegerValueField(up, $.kCGMouseEventClickState, i + 1);
      $.CGEventPost($.kCGHIDEventTap, down);
      $.CGEventPost($.kCGHIDEventTap, up);
    }
  }
  return JSON.stringify({ ok: true, x: px, y: py });
}
`.trim();

const MACOS_KEYS_JXA = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const se = Application("System Events");
  const opts = Array.isArray(req.modifiers) && req.modifiers.length > 0 ? { using: req.modifiers } : undefined;
  for (let i = 0; i < req.repeat; i++) {
    if (req.kind === "keyCode") {
      if (opts) se.keyCode(req.keyCode, opts);
      else se.keyCode(req.keyCode);
    } else {
      if (opts) se.keystroke(req.key, opts);
      else se.keystroke(req.key);
    }
  }
  return JSON.stringify({ ok: true });
}
`.trim();

const MACOS_TYPE_JXA = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  Application("System Events").keystroke(String(req.text || ""));
  return JSON.stringify({ ok: true });
}
`.trim();

const MACOS_CLIPBOARD_WRITE_JXA = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  app.setTheClipboardTo(String(req.text || ""));
  return JSON.stringify({ ok: true });
}
`.trim();

/**
 * macOS (`darwin`) platform adapter backed by JXA/AXUIElement, Quartz CGEvents,
 * `screencapture` / ScreenCaptureKit permissions, CoreAudio, and Apple Silicon Metal telemetry.
 */
export class MacOsPlatformAdapter implements PlatformAdapter {
  readonly platform = "darwin" as const;
  private readonly runCommand: MacOsCommandRunner;
  private readonly spawnCommand: MacOsSpawnCommand;
  private readonly antiCheatGuard: AntiCheatBoundaryGuard | null;
  private readonly env: NodeJS.ProcessEnv;
  private readonly darwinHandsBinaryPath?: string | null;
  private readonly appRoot?: string;
  private readonly checkFileExists?: (path: string) => boolean;
  private readonly validateBinaryPath?: MacOsAudioCaptureResolveDeps["validateBinaryPath"];
  private readonly resolvePathExecutable?: MacOsAudioCaptureResolveDeps["resolvePathExecutable"];
  private readonly allowedBinaryRoots?: readonly string[];
  private readonly substrate: NativeSubstrateSupervisor | null;
  private readonly ownsSubstrate: boolean;
  readonly nativeSubstrate?: NativeSubstrateProbe;

  constructor(options: MacOsAdapterOptions = {}) {
    this.runCommand = options.runCommand ?? defaultRun;
    this.antiCheatGuard = options.antiCheatGuard ?? null;
    this.env = options.env ?? process.env;
    this.appRoot = options.appRoot;
    this.checkFileExists = options.checkFileExists;
    this.validateBinaryPath = options.validateBinaryPath;
    this.resolvePathExecutable = options.resolvePathExecutable;
    this.allowedBinaryRoots = options.allowedBinaryRoots;
    if (options.darwinHandsBinaryPath !== undefined) {
      this.darwinHandsBinaryPath = options.darwinHandsBinaryPath;
    } else if (
      options.nativeSubstrate &&
      !(options.nativeSubstrate instanceof NativeSubstrateSupervisor) &&
      options.nativeSubstrate.binaryPath !== undefined
    ) {
      this.darwinHandsBinaryPath = options.nativeSubstrate.binaryPath;
    }
    this.spawnCommand =
      options.spawnCommand ??
      ((command, args, spawnOpts) =>
        spawn(command, [...args], {
          stdio: ["ignore", "pipe", "pipe"],
          ...(spawnOpts?.env ? { env: spawnOpts.env } : {}),
          windowsHide: true,
        }));

    if (options.nativeSubstrate instanceof NativeSubstrateSupervisor) {
      this.substrate = options.nativeSubstrate;
      this.ownsSubstrate = false;
    } else if (options.nativeSubstrate?.enabled) {
      const bin =
        options.nativeSubstrate.binaryPath !== undefined
          ? options.nativeSubstrate.binaryPath
          : resolveNativeDarwinHandsBinary(
              this.appRoot ?? resolveBundledRoot(process.cwd()),
              this.env["ASTRA_NAVI_DARWIN_HANDS_BIN"],
              this.checkFileExists,
            );
      this.substrate = new NativeSubstrateSupervisor({
        platform: "darwin",
        binaryPath: bin,
        expectedSha256: options.nativeSubstrate.expectedSha256,
        verifySignature: options.nativeSubstrate.verifySignature,
        maxRestarts: options.nativeSubstrate.maxRestarts,
        requestTimeoutMs: options.nativeSubstrate.requestTimeoutMs,
        env: this.env,
      });
      this.ownsSubstrate = true;
    } else if (
      options.nativeSubstrate?.enabled !== false &&
      this.darwinHandsBinaryPath !== null
    ) {
      // Auto-discover compiled `darwin-hands` so macOS routes layout/controls/press/fill/pointer/keys/scroll
      // through persistent ANHF RPCs without spawning `osascript` per call.
      const autoBin =
        typeof this.darwinHandsBinaryPath === "string" && this.darwinHandsBinaryPath.trim()
          ? this.darwinHandsBinaryPath.trim()
          : resolveNativeDarwinHandsBinary(
              this.appRoot ?? resolveBundledRoot(process.cwd()),
              this.env["ASTRA_NAVI_DARWIN_HANDS_BIN"],
              this.checkFileExists,
            );
      if (autoBin) {
        this.substrate = new NativeSubstrateSupervisor({
          platform: "darwin",
          binaryPath: autoBin,
          env: this.env,
        });
        this.ownsSubstrate = true;
      } else {
        this.substrate = null;
        this.ownsSubstrate = false;
      }
    } else {
      this.substrate = null;
      this.ownsSubstrate = false;
    }

    if (this.substrate) {
      const sup = this.substrate;
      this.nativeSubstrate = {
        diagnostics: () => sup.diagnostics(),
        controlPlane: () => sup.controlPlane(),
        actionRing: () => sup.actionRing(),
        queryMediaState: async () => {
          const res = await sup.withFallback<NativeMediaStateResult>(
            (s) => s.queryMediaState({ excludePids: [process.pid] }),
            async () => {
              const playing = await this.media.nowPlaying().catch(() => []);
              return {
                mediaPlaying: playing.some((p) => p.status.toLowerCase() === "playing"),
                players: playing.map((p) => ({ player: p.player, status: p.status })),
                micActive: false,
                micActiveClients: [],
                source: "fallback-jxa",
              };
            },
          );
          return res.value;
        },
        queryCursorAndWindow: async () => {
          const res = await sup.withFallback<NativeCursorAndWindowResult>(
            (s) => s.queryCursorAndWindow(),
            async () => {
              const layout = await this.windowManager.layout().catch(() => null);
              const active = layout?.windows.find((w) => w.active) ?? null;
              return {
                cursor: { x: 0, y: 0, available: false },
                window: active
                  ? { id: active.id, app: active.app, title: active.title, pid: active.pid }
                  : null,
                focusedElement: null,
                titleRedacted: false,
                source: "fallback-jxa",
              };
            },
          );
          return res.value;
        },
        dispose: () => sup.dispose(),
      };
    }
  }

  getNativeSubstrate(): NativeSubstrateSupervisor | null {
    return this.substrate;
  }

  /** Reports whether persistent native `darwin-hands` ANHF RPCs are active (`"native"`) or JXA fallback (`"jxa"`). */
  activeAutomationBackend(): "native" | "jxa" {
    return this.usableNativeSubstrate() ? "native" : "jxa";
  }

  private usableNativeSubstrate(): NativeSubstrateSupervisor | null {
    const sup = this.substrate;
    if (!sup) return null;
    const st = sup.state();
    if (st === "degraded" || st === "disposed") return null;
    if (!sup.diagnostics().binaryPath) return null;
    return sup;
  }

  dispose(): void {
    if (this.ownsSubstrate) {
      this.substrate?.dispose();
    }
  }

  private assertHidAllowed(action: string, ...targets: (string | undefined)[]): void {
    assertAntiCheatBoundary(action, { guard: this.antiCheatGuard, targets });
  }

  private async jxa<T>(script: string, payload?: unknown): Promise<T | null> {
    try {
      const args =
        payload !== undefined
          ? ["-l", "JavaScript", "-e", script, "--", JSON.stringify(payload)]
          : ["-l", "JavaScript", "-e", script];
      const { stdout } = await this.runCommand("osascript", args);
      return JSON.parse(stdout) as T;
    } catch {
      return null;
    }
  }

  private async fetchControlRecords(target: {
    pid: number;
    title: string;
    app?: string;
  }): Promise<MacOsAxControlRecord[]> {
    if (!Number.isInteger(target.pid) || target.pid <= 0) {
      return [];
    }
    try {
      const { stdout } = await this.runCommand("osascript", [
        "-l",
        "JavaScript",
        "-e",
        MACOS_CONTROLS_JXA,
        "--",
        JSON.stringify({ pid: target.pid, title: target.title }),
      ]);
      return parseMacOsAxControlRecords(stdout);
    } catch {
      return [];
    }
  }

  readonly windowManager: PlatformAdapter["windowManager"] = {
    layout: async (): Promise<DesktopLayout> => {
      const sup = this.usableNativeSubstrate();
      if (sup) {
        try {
          const nativeLayout = await sup.call<Record<string, unknown>>("layout", {});
          if (nativeLayout && typeof nativeLayout === "object") {
            return parseMacOsWindowsObject(nativeLayout);
          }
        } catch {
          // Clean fallback to JXA when darwin-hands is unavailable or fails transport.
        }
      }
      const script = `
        const se = Application("System Events");
        const finder = Application("Finder");
        const bounds = finder.desktop.window.bounds();
        const wins = [];
        for (const p of se.applicationProcesses.whose({ backgroundOnly: false })()) {
          const appName = p.name();
          const pid = p.unixId();
          const active = p.frontmost();
          for (const w of p.windows()) {
            const pos = w.position();
            const sz = w.size();
            wins.push({
              id: pid + ":" + w.name(),
              title: w.name(),
              app: appName,
              pid,
              active,
              minimized: false,
              fullScreen: Boolean(w.attributes.byName("AXFullScreen").value()),
              dialog: false,
              x: pos[0], y: pos[1], width: sz[0], height: sz[1]
            });
          }
        }
        JSON.stringify({ width: bounds[2] || 1728, height: bounds[3] || 1117, windows: wins });
      `;
      try {
        const { stdout } = await this.runCommand("osascript", ["-l", "JavaScript", "-e", script]);
        return parseMacOsWindowsJson(stdout);
      } catch {
        return { windows: [], width: 1728, height: 1117 };
      }
    },

    windowAt: async (x: number, y: number) => {
      const { windows } = await this.windowManager.layout();
      const hit = windows.find(
        (w) => !w.minimized && x >= w.x && x <= w.x + w.width && y >= w.y && y <= w.y + w.height,
      );
      return hit ? { id: hit.id, app: hit.app, title: hit.title } : null;
    },

    act: async (windowId: string, action: WindowAction): Promise<boolean> => {
      this.assertHidAllowed(`window:${action}`, windowId);
      const colonIdx = windowId.indexOf(":");
      const pid = Number(colonIdx >= 0 ? windowId.slice(0, colonIdx) : windowId);
      const title = colonIdx >= 0 ? windowId.slice(colonIdx + 1) : "";
      if (!Number.isInteger(pid) || pid <= 0) return false;
      const normalized = normalizeMacOsWindowAction(action);
      if (!normalized) return false;
      return (
        (await this.jxa<boolean>(MACOS_WINDOW_ACT_JXA, {
          pid,
          title,
          action: normalized,
        })) === true
      );
    },

    lockScreen: async (): Promise<void> => {
      if (this.antiCheatGuard?.isVirtualHidLocked()) {
        this.assertHidAllowed("lock_screen");
      }
      await this.runCommand("osascript", [
        "-e",
        'tell application "System Events" to keystroke "q" using {command down, control down}',
      ]);
    },
  };

  readonly accessibilityTree: PlatformAdapter["accessibilityTree"] = {
    controls: async (target, words): Promise<ControlList> => {
      if (
        this.antiCheatGuard?.isVirtualHidLocked() ||
        findProtectedGameTarget(target.app, target.title)
      ) {
        this.assertHidAllowed("controls", target.app, target.title);
      }
      const sup = this.usableNativeSubstrate();
      if (sup) {
        try {
          const raw = await sup.call<Record<string, unknown>>("controls", {
            pid: target.pid,
            title: target.title,
            words: words ?? "",
          });
          if (raw && typeof raw === "object") {
            let controls = normalizeNativeMacControlsList(raw["controls"]);
            if (words) {
              const needle = words.toLowerCase();
              controls = controls.filter((c) => c.name.toLowerCase().includes(needle));
            }
            return {
              window: typeof raw["window"] === "string" ? raw["window"] : target.title,
              controls,
              more: typeof raw["more"] === "number" ? raw["more"] : 0,
              text: Array.isArray(raw["text"])
                ? raw["text"].filter((line): line is string => typeof line === "string")
                : [],
            };
          }
        } catch {
          // Clean fallback to JXA when darwin-hands is unavailable or fails transport.
        }
      }
      const records = await this.fetchControlRecords(target);
      let controls: Control[] = records.map((record) => ({
        n: record.n,
        kind: record.kind,
        name: record.name,
        on: record.on,
        value: record.value,
        focused: record.focused,
        ...(record.rect ? { rect: record.rect } : {}),
      }));
      if (words) {
        const needle = words.toLowerCase();
        controls = controls.filter((c) => c.name.toLowerCase().includes(needle));
      }
      return { window: target.title, controls, more: 0, text: [] };
    },

    press: async (target, control) => {
      this.assertHidAllowed("press", target.app, target.title);
      const sup = this.usableNativeSubstrate();
      if (sup) {
        try {
          const raw = await sup.call<Record<string, unknown>>("press", {
            pid: target.pid,
            title: target.title,
            ...(control.name !== undefined ? { name: control.name } : {}),
            ...(control.which !== undefined ? { which: control.which } : {}),
          });
          if (raw && typeof raw === "object") {
            return {
              kind: typeof raw["kind"] === "string" ? raw["kind"] : "button",
              name: typeof raw["name"] === "string" ? raw["name"] : (control.name ?? ""),
              ...(typeof raw["on"] === "boolean" ? { on: raw["on"] } : {}),
            };
          }
        } catch (err) {
          if (isMacOsNativeRefusalError(err)) {
            throw err instanceof Error ? err : new Error(String(err));
          }
          // Transport/availability error -> fall back cleanly to JXA.
        }
      }
      const records = await this.fetchControlRecords(target);
      const matched = matchControlExact(records, control);
      if (matched.kind === "none") {
        throw new Error(
          `macOS AXUIElement control "${control.name ?? `#${control.which ?? 1}`}" not found.`,
        );
      }
      if (matched.kind === "ambiguous") {
        throw new Error(
          `macOS AXUIElement control "${control.name ?? `#${control.which ?? 1}`}" is ambiguous (${matched.choices.length} matches).`,
        );
      }
      const picked = matched.control as MacOsAxControlRecord;
      if (isMacOsSecureTextField(picked.axRole, picked.axSubrole, picked.kind)) {
        throw new Error("Refused to press macOS AXSecureTextField control.");
      }
      const { stdout } = await this.runCommand("osascript", [
        "-l",
        "JavaScript",
        "-e",
        MACOS_ACT_CONTROL_JXA,
        "--",
        JSON.stringify({
          pid: target.pid,
          windowTitle: target.title,
          axPath: picked.axPath,
          axIndex: picked.axIndex,
          expectedRole: picked.axRole,
          expectedName: picked.name,
          action: "press",
        }),
      ]);
      if (stdout.trim()) {
        try {
          const res = JSON.parse(stdout) as { ok?: boolean; error?: string };
          if (res.ok === false) {
            throw new Error(res.error || "macOS AXUIElement press failed.");
          }
        } catch (err) {
          if (err instanceof Error && !err.message.includes("JSON")) throw err;
        }
      }
      return { kind: picked.kind, name: picked.name, on: !picked.on };
    },

    fill: async (target, control, text) => {
      this.assertHidAllowed("fill", target.app, target.title);
      const sup = this.usableNativeSubstrate();
      if (sup) {
        try {
          const raw = await sup.call<Record<string, unknown>>("fill", {
            pid: target.pid,
            title: target.title,
            ...(control.name !== undefined ? { name: control.name } : {}),
            ...(control.which !== undefined ? { which: control.which } : {}),
            text,
          });
          if (raw && typeof raw === "object") {
            return {
              field: typeof raw["field"] === "string" ? raw["field"] : (control.name ?? ""),
              now: typeof raw["now"] === "string" ? raw["now"] : text,
            };
          }
        } catch (err) {
          if (isMacOsNativeRefusalError(err)) {
            throw err instanceof Error ? err : new Error(String(err));
          }
          // Transport/availability error -> fall back cleanly to JXA.
        }
      }
      const records = await this.fetchControlRecords(target);
      const matched = matchControlExact(records, control);
      if (matched.kind === "none") {
        throw new Error(
          `macOS text field "${control.name ?? `#${control.which ?? 1}`}" not found.`,
        );
      }
      if (matched.kind === "ambiguous") {
        throw new Error(
          `macOS text field "${control.name ?? `#${control.which ?? 1}`}" is ambiguous (${matched.choices.length} matches).`,
        );
      }
      const picked = matched.control as MacOsAxControlRecord;
      if (isMacOsSecureTextField(picked.axRole, picked.axSubrole, picked.kind)) {
        throw new Error("Refused to fill macOS AXSecureTextField password control.");
      }
      const { stdout } = await this.runCommand("osascript", [
        "-l",
        "JavaScript",
        "-e",
        MACOS_ACT_CONTROL_JXA,
        "--",
        JSON.stringify({
          pid: target.pid,
          windowTitle: target.title,
          axPath: picked.axPath,
          axIndex: picked.axIndex,
          expectedRole: picked.axRole,
          expectedName: picked.name,
          action: "fill",
          text,
        }),
      ]);
      if (stdout.trim()) {
        try {
          const res = JSON.parse(stdout) as { ok?: boolean; error?: string };
          if (res.ok === false) {
            throw new Error(res.error || "macOS AXUIElement fill failed.");
          }
        } catch (err) {
          if (err instanceof Error && !err.message.includes("JSON")) throw err;
        }
      }
      return { field: picked.name, now: text };
    },
  };

  readonly inputInjector: PlatformAdapter["inputInjector"] = {
    pointer: async (x, y, click, screen): Promise<void> => {
      this.assertHidAllowed("pointer");
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new Error("Pointer coordinates must be finite numbers.");
      }
      const sup = this.usableNativeSubstrate();
      if (sup) {
        try {
          const normalized = x >= 0 && x <= 1 && y >= 0 && y <= 1;
          await sup.call("pointer", {
            x,
            y,
            normalized,
            button: click?.button ?? null,
            clicks: click ? Math.max(1, Math.min(3, Math.trunc(click.clicks))) : 0,
          });
          return;
        } catch {
          // Clean fallback to JXA when darwin-hands is unavailable.
        }
      }
      const layout =
        screen && screen.width > 0 && screen.height > 0
          ? screen
          : await this.windowManager
              .layout()
              .catch(() => ({ width: 1728, height: 1117, originX: 0, originY: 0, windows: [] }));
      const scaled = scaleMacOsPointerCoords(
        x,
        y,
        layout.width,
        layout.height,
        layout.originX ?? 0,
        layout.originY ?? 0,
      );
      await this.runCommand("osascript", [
        "-l",
        "JavaScript",
        "-e",
        MACOS_POINTER_JXA,
        "--",
        JSON.stringify({
          x: scaled.x,
          y: scaled.y,
          normX: scaled.normalized ? x : null,
          normY: scaled.normalized ? y : null,
          button: click?.button ?? null,
          clicks: click ? Math.max(1, Math.min(3, Math.trunc(click.clicks))) : 0,
        }),
      ]);
    },

    keys: async (combo, times = 1): Promise<void> => {
      this.assertHidAllowed("keys");
      const resolved = resolveMacOsKeyStroke(combo, times);
      const sup = this.usableNativeSubstrate();
      if (sup) {
        try {
          await sup.call("keys", {
            keys: [...combo],
            times: resolved.repeat,
          });
          return;
        } catch {
          // Clean fallback to JXA when darwin-hands is unavailable.
        }
      }
      await this.runCommand("osascript", [
        "-l",
        "JavaScript",
        "-e",
        MACOS_KEYS_JXA,
        "--",
        JSON.stringify(resolved),
      ]);
    },

    type: async (text): Promise<void> => {
      this.assertHidAllowed("type");
      await this.runCommand("osascript", [
        "-l",
        "JavaScript",
        "-e",
        MACOS_TYPE_JXA,
        "--",
        JSON.stringify({ text }),
      ]);
    },

    scroll: async (notches): Promise<void> => {
      this.assertHidAllowed("scroll");
      const sup = this.usableNativeSubstrate();
      if (sup) {
        try {
          await sup.call("scroll", { notches: Math.trunc(notches) });
          return;
        } catch {
          // Clean fallback to JXA when darwin-hands is unavailable.
        }
      }
      await this.runCommand("osascript", [
        "-l",
        "JavaScript",
        "-e",
        `ObjC.import("ApplicationServices"); const ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 1, ${-Math.trunc(notches)}); $.CGEventPost($.kCGHIDEventTap, ev);`,
      ]);
    },
  };

  readonly clipboard: NonNullable<PlatformAdapter["clipboard"]> = {
    read: async () => {
      const { stdout } = await this.runCommand("pbpaste", []);
      return stdout;
    },
    write: async (text) => {
      if (this.antiCheatGuard?.isVirtualHidLocked()) {
        this.assertHidAllowed("clipboard:write");
      }
      await this.runCommand("osascript", [
        "-l",
        "JavaScript",
        "-e",
        MACOS_CLIPBOARD_WRITE_JXA,
        "--",
        JSON.stringify({ text }),
      ]);
    },
  };

  readonly media: NonNullable<PlatformAdapter["media"]> = {
    nowPlaying: async () => {
      const res = await this.jxa<NowPlaying[]>(
        `const out = []; for (const name of ["Music", "Spotify"]) { try { const a = Application(name); if (a.running() && a.playerState() !== "stopped") { const t = a.currentTrack(); out.push({ player: name, status: String(a.playerState() || "playing"), title: String(t.name() || ""), artist: String(t.artist() || "") }); } } catch {} } JSON.stringify(out);`,
      );
      return res ?? [];
    },
    control: async (action: MediaAction) => {
      const op =
        action === "play"
          ? "play()"
          : action === "pause"
            ? "pause()"
            : action === "play_pause"
              ? "playpause()"
              : action === "next"
                ? "nextTrack()"
                : "previousTrack()";
      await this.jxa(
        `for (const name of ["Music", "Spotify"]) { try { const a = Application(name); if (a.running()) { a.${op}; break; } } catch {} } JSON.stringify(true);`,
      );
      const list = await this.media.nowPlaying();
      return list[0] ?? null;
    },
    getVolume: async () => {
      const res = await this.jxa<{ percent: number; muted: boolean }>(
        `const a = Application.currentApplication(); a.includeStandardAdditions = true; const s = a.getVolumeSettings(); JSON.stringify({ percent: s.outputVolume, muted: s.outputMuted });`,
      );
      return res ?? { percent: 50, muted: false };
    },
    setVolume: async (percent) => {
      const clamped = Math.max(0, Math.min(100, Math.round(percent)));
      await this.runCommand("osascript", ["-e", `set volume output volume ${clamped}`]);
      return this.media.getVolume();
    },
    setMuted: async (muted) => {
      await this.runCommand("osascript", ["-e", `set volume output muted ${muted ? "true" : "false"}`]);
      return this.media.getVolume();
    },
  };

  readonly screenCapture: PlatformAdapter["screenCapture"] = {
    captureWindow: async (window, outPath): Promise<void> => {
      const rect = `${Math.round(window.x)},${Math.round(window.y)},${Math.max(1, Math.round(window.width))},${Math.max(1, Math.round(window.height))}`;
      await this.runCommand("screencapture", ["-x", "-t", "png", "-R", rect, outPath]);
    },
    captureScreen: async (outPath): Promise<void> => {
      const layout = await this.windowManager.layout().catch(() => null);
      if (
        layout &&
        layout.width > 0 &&
        layout.height > 0 &&
        (typeof layout.originX === "number" ||
          typeof layout.originY === "number" ||
          layout.windows.length > 0)
      ) {
        const rect = `${Math.round(layout.originX ?? 0)},${Math.round(layout.originY ?? 0)},${Math.max(1, Math.round(layout.width))},${Math.max(1, Math.round(layout.height))}`;
        await this.runCommand("screencapture", ["-x", "-t", "png", "-R", rect, outPath]);
        return;
      }
      await this.runCommand("screencapture", ["-x", "-t", "png", outPath]);
    },
  };

  readonly audioLoopback: PlatformAdapter["audioLoopback"] & {
    spawnCapture(source?: string, options?: MacOsAudioCaptureOptions): EarsProcess;
  } = {
    isAvailable: async () => {
      try {
        resolveMacOsAudioCapturePlan("system", undefined, {
          darwinHandsBinaryPath: this.darwinHandsBinaryPath,
          appRoot: this.appRoot,
          env: this.env,
          checkExists: this.checkFileExists,
          validateBinaryPath: this.validateBinaryPath,
          resolvePathExecutable: this.resolvePathExecutable,
          allowedBinaryRoots: this.allowedBinaryRoots,
        });
        return true;
      } catch {
        const streams = await this.audioLoopback.listStreams();
        return streams.length > 0;
      }
    },
    listStreams: async () => {
      try {
        const { stdout } = await this.runCommand("system_profiler", ["SPAudioDataType", "-json"]);
        return parseCoreAudioDevices(stdout);
      } catch {
        return [];
      }
    },
    spawnCapture: (source?: string, options?: MacOsAudioCaptureOptions): EarsProcess => {
      const plan = resolveMacOsAudioCapturePlan(source, options, {
        darwinHandsBinaryPath: this.darwinHandsBinaryPath,
        appRoot: this.appRoot,
        env: this.env,
        checkExists: this.checkFileExists,
        validateBinaryPath: this.validateBinaryPath,
        resolvePathExecutable: this.resolvePathExecutable,
        allowedBinaryRoots: this.allowedBinaryRoots,
      });
      return this.spawnCommand(plan.command, plan.args, {
        env: plan.env,
      }) as unknown as EarsProcess;
    },
  };

  readonly systemNotices: PlatformAdapter["systemNotices"] = {
    isAvailable: async () => true,
    spawnMonitor: () =>
      this.spawnCommand("log", [
        "stream",
        "--predicate",
        'subsystem == "com.apple.unc"',
        "--style",
        "ndjson",
      ]) as unknown as MonitorChild,
  };

  readonly gameDetector: PlatformAdapter["gameDetector"] = {
    activeFullscreenGame: async () => {
      const { windows } = await this.windowManager.layout();
      const fs = windows.find((w) => {
        if (!w.fullScreen || w.minimized) return false;
        const lower = w.app.toLowerCase();
        return KNOWN_MAC_GAME_APPS.some((g) => lower.includes(g));
      });
      return fs ? fs.app : null;
    },

    gpuVramStatus: async () => {
      try {
        const [{ stdout: memOut }, { stdout: vmOut }, { stdout: brandOut }] = await Promise.all([
          this.runCommand("sysctl", ["-n", "hw.memsize"]),
          this.runCommand("vm_stat", []),
          this.runCommand("sysctl", ["-n", "machdep.cpu.brand_string"]),
        ]);
        const info = parseMacOsSysctlMemory(memOut, vmOut, brandOut);
        return {
          totalBytes: info.totalBytes,
          freeBytes: info.freeBytes,
          utilizationPercent: info.utilizationPercent,
          source: info.source,
        };
      } catch {
        return null;
      }
    },
  };
}
