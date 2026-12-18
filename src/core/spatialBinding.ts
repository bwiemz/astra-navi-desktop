import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { computeActiveWindowDirection, type ScreenRect } from "../shared/hologramCamera.ts";
import {
  desktopLayout,
  detectLinuxWindowBackend,
  windowAt,
  type DesktopLayout,
  type DesktopRunner,
} from "./desktop.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import { forgetListed } from "./operateRules.ts";
import type { PlatformAdapter } from "./platform/adapter.ts";
import {
  CANONICAL_PRIVATE_APPS,
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "./privacyDefaults.ts";
import { withoutSecrets } from "./secrets.ts";

export interface SpatialCoordinates {
  x: number;
  y: number;
}

export type SpatialCursorProvider =
  | (() => SpatialCoordinates | null | Promise<SpatialCoordinates | null>)
  | {
      getCursorPosition(): SpatialCoordinates | null | Promise<SpatialCoordinates | null>;
    };

export type SpatialOcrFallback = (
  x: number,
  y: number,
  window: SpatialWindowInfo | null,
) => Promise<SpatialElementInfo | null>;

export interface SpatialBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SpatialWindowInfo {
  id: string;
  app: string;
  title: string;
  pid?: number;
  bounds?: SpatialBounds;
}

export interface SpatialElementInfo {
  role: string;
  subrole?: string;
  password?: boolean;
  name: string;
  value?: string;
  preview?: string;
  bounds?: SpatialBounds;
}

export interface SpatialContext {
  coordinates: SpatialCoordinates;
  x: number;
  y: number;
  window: SpatialWindowInfo | null;
  element: SpatialElementInfo | null;
  utterance?: string;
  platform: NodeJS.Platform;
  capturedAtMs: number;
  stale: boolean;
  degraded: boolean;
  /** True when ExclusionPolicy, private/banking window rules, or password/AXSecureTextField rules blocked capture. */
  excluded?: boolean;
  blockedReason?: "excluded_window" | "password_field" | "excluded_element";
  promptContext: string;
  summary: string;
}

export interface SpatialContextBinderOptions {
  platform?: NodeJS.Platform;
  adapter?: PlatformAdapter;
  scriptDir?: string;
  maxAgeMs?: number;
  timeoutMs?: number;
  /** Rolling pointer-dwell history window in ms for deictic "compare these two" (default `2_500`). */
  dwellWindowMs?: number;
  /** Minimum dwell hold duration (ms) for a pointer cluster to qualify as an intentional dwell target (default `120`). */
  minDwellMs?: number;
  /** Explicitly opt in to legacy Python AT-SPI subprocess fallback (`false` by default — 0 Python forks on hot path!). */
  allowLegacyPythonProbe?: boolean;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  runner?: DesktopRunner;
  excludedApps?: readonly string[];
  /** Unified ExclusionPolicy enforced before returning window/element context or OCR fallback (`O-3a`). */
  exclusionPolicy?: ExclusionPolicy | (() => ExclusionPolicy | null | undefined);
  /** Injectable live cursor provider (e.g. Electron `screen.getCursorScreenPoint` or Wayland/IPC bridge). */
  cursorProvider?: SpatialCursorProvider;
  getCursorPosition?: () => SpatialCoordinates | null | Promise<SpatialCoordinates | null>;
  getWindowAt?: (x: number, y: number) => Promise<SpatialWindowInfo | null>;
  getElementAtPoint?: (
    x: number,
    y: number,
    window: SpatialWindowInfo | null,
  ) => Promise<SpatialElementInfo | null>;
  /** Optional local OCR fallback around `(x, y)` invoked ONLY after ExclusionPolicy & password checks pass. */
  ocrFallback?: SpatialOcrFallback;
}

/** Persistent live AT-SPI2 / UIA / AX snapshot streamed from the compiled native helper (`< 20 ms`, 0 Python forks). */
export interface NativeSpatialStateSnapshot {
  readonly cursor?: SpatialCoordinates | null;
  readonly window?: SpatialWindowInfo | null;
  readonly focusedElement?: SpatialElementInfo | null;
  readonly elements?: readonly SpatialElementInfo[];
  readonly capturedAtMs?: number;
  readonly source?: "linux-atspi-dbus" | "win32-uia" | "darwin-ax" | "native-substrate";
}

export interface PointerDwellSample {
  readonly x: number;
  readonly y: number;
  readonly timestampMs: number;
  readonly window?: SpatialWindowInfo | null;
  readonly element?: SpatialElementInfo | null;
}

export interface PointerDwellTarget {
  readonly x: number;
  readonly y: number;
  readonly firstSeenMs: number;
  readonly lastSeenMs: number;
  readonly dwellDurationMs: number;
  readonly sampleCount: number;
  readonly window: SpatialWindowInfo | null;
  readonly element: SpatialElementInfo | null;
}

export interface CompareDeicticResolution {
  readonly matched: boolean;
  readonly targets: readonly PointerDwellTarget[];
  readonly promptContext: string;
}

const DEFAULT_MAX_AGE_MS = 10_000;
/** Hot-path native probe budget (`< 20 ms` persistent native AT-SPI2/UIA/AX state). */
export const DEFAULT_HOT_PROBE_TIMEOUT_MS = 20;
const DEFAULT_PROBE_TIMEOUT_MS = DEFAULT_HOT_PROBE_TIMEOUT_MS;
const MAX_PROBE_TIMEOUT_MS = 800;
const DEFAULT_MAX_TEXT_CHARS = 256;
/** Rolling `2.5 s` pointer-dwell buffer window for zero-lag "compare these two" deictic pointing. */
export const POINTER_DWELL_WINDOW_MS = 2_500;
const DEFAULT_MIN_DWELL_MS = 120;
const DWELL_CLUSTER_RADIUS_PX = 28;
const MAX_DWELL_SAMPLES = 256;
const MAX_DWELL_TARGETS = 8;

const COMPARE_DEICTIC_RE =
  /\b(?:compare\s+(?:these\s+two|those\s+two|this\s+and\s+that|them|both)|difference\s+between\s+(?:these|those|this\s+and\s+that)|which\s+(?:one|of\s+these)\s+is)\b|(?:これらを比較|この2つ|この二つ|これとそれ|比较这两个|对比这两个|这两个有什么区别)/i;

const DEFAULT_EXCLUDED_APPS = [
  ...new Set([...CANONICAL_PRIVATE_APPS, "kwalletmanager", "pass"]),
];

const DEICTIC_RE =
  /\b(this|that|these|those|here|there)\b|(?:\b(?:what(?:'s| is)\s+(?:this|that)|(?:explain|summarize|read|check|fix|open|close|click|highlight|translate|rewrite|delete|copy|move|inspect|look\s+at)\s+it)\b)/i;

/**
 * The pointing words of the other languages she speaks (Japanese, Chinese), which have no
 * spaces for `\b` to find. Left out on purpose, because they are said without pointing at
 * anything far more often than with: Japanese fillers and linking words (あの, その, それで,
 * それから, あれば) and Chinese 那么 / 那 alone ("then"). A word left out sends nothing.
 */
const DEICTIC_CJK_RE =
  /これ|この|ここ|こっち|こちら|それ(?!で|から|じゃ|なら|ぞれ|ほど|とも)|そこ(?!そこ)|あれ(?!ば)|あそこ|[这這]|那(?:个|個|些|里|裡|儿|兒|边|邊|是)/;

const CONTROL_AND_BIDI_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

const HTML_TAG_RE = /<[^>]*>/g;

const ATSPI_POINT_SCRIPT = `
import json, sys
import gi
gi.require_version("Atspi", "2.0")
from gi.repository import Atspi

x = int(float(sys.argv[1]))
y = int(float(sys.argv[2]))
target_pid = int(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] else None
target_app = sys.argv[4].strip().lower() if len(sys.argv) > 4 and sys.argv[4] else ""
target_title = sys.argv[5].strip().lower() if len(sys.argv) > 5 and sys.argv[5] else ""

def safe_text(obj):
    try:
        name = obj.get_name() or ""
    except Exception:
        name = ""
    try:
        role = obj.get_role_name() or ""
    except Exception:
        role = ""
    val = None
    is_pw = False
    try:
        r = obj.get_role()
        if r == Atspi.Role.PASSWORD_TEXT:
            is_pw = True
            name = ""
            val = None
        else:
            ti = obj.get_text_iface()
            if ti is not None:
                n = min(ti.get_character_count(), 256)
                if n > 0:
                    val = ti.get_text(0, n)
    except Exception:
        val = None
    bounds = None
    try:
        ci = obj.get_component_iface()
        if ci is not None:
            ext = ci.get_extents(Atspi.CoordType.SCREEN)
            bounds = {"x": int(ext.x), "y": int(ext.y), "width": int(ext.width), "height": int(ext.height)}
    except Exception:
        bounds = None
    return {"role": role, "name": name, "value": val, "password": is_pw, "bounds": bounds}

def hit_leaf(node, depth=0):
    if node is None or depth > 18:
        return None
    best = node
    try:
        ci = node.get_component_iface()
        if ci is not None:
            child = ci.get_accessible_at_point(x, y, Atspi.CoordType.SCREEN)
            if child is not None and child != node:
                deeper = hit_leaf(child, depth + 1)
                if deeper is not None:
                    return deeper
                return child
    except Exception:
        pass
    try:
        count = min(node.get_child_count(), 100)
        for i in range(count):
            ch = node.get_child_at_index(i)
            if ch is None:
                continue
            ci = ch.get_component_iface()
            if ci is None:
                continue
            ext = ci.get_extents(Atspi.CoordType.SCREEN)
            if ext.width > 0 and ext.height > 0 and ext.x <= x <= ext.x + ext.width and ext.y <= y <= ext.y + ext.height:
                deeper = hit_leaf(ch, depth + 1)
                if deeper is not None:
                    return deeper
                best = ch
    except Exception:
        pass
    return best

def frame_contains_point(node):
    try:
        for j in range(min(node.get_child_count(), 50)):
            w = node.get_child_at_index(j)
            if w is None:
                continue
            ci = w.get_component_iface()
            if ci is not None:
                ext = ci.get_extents(Atspi.CoordType.SCREEN)
                if ext.width > 0 and ext.height > 0 and ext.x <= x <= ext.x + ext.width and ext.y <= y <= ext.y + ext.height:
                    return True
    except Exception:
        pass
    return False

def frame_matches_title(node, title_lower):
    if not title_lower:
        return False
    try:
        for j in range(min(node.get_child_count(), 50)):
            w = node.get_child_at_index(j)
            if w is None:
                continue
            wname = (w.get_name() or "").strip().lower()
            if wname and (wname == title_lower or title_lower in wname or wname in title_lower):
                return True
    except Exception:
        pass
    return False

desktop = Atspi.get_desktop(0)
chosen_app = None
apps = []
for i in range(desktop.get_child_count()):
    app = desktop.get_child_at_index(i)
    if app is not None:
        apps.append(app)

if target_pid is not None:
    for app in apps:
        try:
            if app.get_process_id() == target_pid:
                chosen_app = app
                break
        except Exception:
            continue
else:
    best_score = -1
    for app in apps:
        score = 0
        try:
            aname = (app.get_name() or "").strip().lower()
        except Exception:
            aname = ""
        if target_app and aname:
            if aname == target_app:
                score += 4
            elif target_app in aname or aname in target_app:
                score += 2
        if target_title and frame_matches_title(app, target_title):
            score += 3
        if frame_contains_point(app):
            score += 2
        if score > best_score and (score >= 2 or (not target_app and not target_title)):
            best_score = score
            chosen_app = app
    if chosen_app is None and apps:
        chosen_app = apps[0]

leaf = hit_leaf(chosen_app) if chosen_app is not None else None
print(json.dumps(safe_text(leaf) if leaf is not None else None))
`;

const X11_POINTER_SCRIPT = `
import ctypes, json
lib = ctypes.CDLL("libX11.so.6")
dpy = lib.XOpenDisplay(None)
if not dpy:
    print("null")
else:
    root = lib.XDefaultRootWindow(dpy)
    rw, cw = ctypes.c_ulong(), ctypes.c_ulong()
    rx, ry, wx, wy = ctypes.c_int(), ctypes.c_int(), ctypes.c_int(), ctypes.c_int()
    mask = ctypes.c_uint()
    ok = lib.XQueryPointer(dpy, root, ctypes.byref(rw), ctypes.byref(cw), ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(wx), ctypes.byref(wy), ctypes.byref(mask))
    lib.XCloseDisplay(dpy)
    print(json.dumps({"x": rx.value, "y": ry.value}) if ok else "null")
`;

function defaultRunner(
  program: string,
  args: readonly string[],
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<string> {
  const clamped = Math.max(50, Math.min(MAX_PROBE_TIMEOUT_MS, timeoutMs));
  return new Promise((resolve, reject) => {
    execFile(
      program,
      args,
      { timeout: clamped, encoding: "utf8", maxBuffer: 512 * 1024 },
      (error, stdout) => {
        if (!error) return resolve(stdout);
        reject(error);
      },
    );
  });
}

/** Escapes untrusted text for an XML attribute or body; also used for 8A's marked pair. */
export function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Sanitizes and XML-escapes an untrusted raw pointer-context string and wraps it
 * inside `<pointed_element untrusted="true">...</pointed_element>` so callers can
 * never spoof attributes or break out of the untrusted XML boundary.
 */
export function formatRawPointerContext(raw: string): string {
  const cleaned = withoutSecrets(
    raw
      .replace(CONTROL_AND_BIDI_RE, " ")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .slice(0, 512)
    .trim();
  if (!cleaned) return "";
  return `<pointed_element untrusted="true">${escapeXmlAttr(cleaned)}</pointed_element>`;
}

/** Strips HTML tags, control/bidi characters, and secrets, capping text to `maxChars` (default 256). */
export function sanitizeSpatialText(raw: string, maxChars = DEFAULT_MAX_TEXT_CHARS): string {
  const limit = Math.max(1, Math.min(DEFAULT_MAX_TEXT_CHARS, Math.trunc(maxChars)));
  const stripped = raw
    .replace(CONTROL_AND_BIDI_RE, " ")
    .replace(HTML_TAG_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  return withoutSecrets(stripped).slice(0, limit).trim();
}

/**
 * True when a spoken utterance contains deictic pointing references ("this", "that", "here",
 * これ, 这个, etc.), in any language she speaks: the recogniser's language is not asked for,
 * since people mix them.
 */
export function isDeicticUtterance(text: string): boolean {
  return DEICTIC_RE.test(text) || DEICTIC_CJK_RE.test(text);
}

/** True when a spoken utterance asks to compare two recently pointed targets ("compare these two"). */
export function isCompareDeicticUtterance(text: string): boolean {
  return COMPARE_DEICTIC_RE.test(text);
}

function normalizeBounds(raw: unknown): SpatialBounds | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const b = raw as Record<string, unknown>;
  const x = b["x"];
  const y = b["y"];
  const width = b["width"];
  const height = b["height"];
  if (
    typeof x === "number" &&
    typeof y === "number" &&
    typeof width === "number" &&
    typeof height === "number" &&
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(width) &&
    Number.isFinite(height)
  ) {
    return {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.max(0, Math.round(width)),
      height: Math.max(0, Math.round(height)),
    };
  }
  return undefined;
}

const PASSWORD_OR_SECURE_ROLE_RE =
  /password|axsecuretextfield|secure[\s_-]*text|secure[\s_-]*field|secure[\s_-]*input/i;

/**
 * True when an accessibility element represents a password or macOS `AXSecureTextField`
 * control (checking `password` flag, `role`, and `subrole`).
 */
export function isPasswordOrSecureElement(
  el: Pick<SpatialElementInfo, "role" | "subrole" | "password"> | null | undefined,
): boolean {
  if (!el) return false;
  if (el.password === true) return true;
  if (typeof el.role === "string" && PASSWORD_OR_SECURE_ROLE_RE.test(el.role)) return true;
  if (typeof el.subrole === "string" && PASSWORD_OR_SECURE_ROLE_RE.test(el.subrole)) return true;
  return false;
}

function resolveWindowPid(
  layout: DesktopLayout | null,
  hit: { id: string; app: string; title: string },
): number | undefined {
  if (!layout || layout.windows.length === 0) return undefined;
  const byId = hit.id ? layout.windows.find((w) => w.id === hit.id) : undefined;
  if (byId && typeof byId.pid === "number" && Number.isFinite(byId.pid) && byId.pid > 0) {
    return Math.trunc(byId.pid);
  }
  const hitApp = hit.app.trim().toLowerCase();
  const hitTitle = hit.title.trim().toLowerCase();
  const exact = layout.windows.find(
    (w) =>
      w.app.trim().toLowerCase() === hitApp &&
      w.title.trim().toLowerCase() === hitTitle &&
      typeof w.pid === "number" &&
      Number.isFinite(w.pid) &&
      w.pid > 0,
  );
  if (exact) return Math.trunc(exact.pid);
  const byApp = hitApp
    ? layout.windows.find(
        (w) =>
          w.app.trim().toLowerCase() === hitApp &&
          typeof w.pid === "number" &&
          Number.isFinite(w.pid) &&
          w.pid > 0,
      )
    : undefined;
  if (byApp) return Math.trunc(byApp.pid);
  const byTitle = hitTitle
    ? layout.windows.find(
        (w) =>
          w.title.trim().toLowerCase() === hitTitle &&
          typeof w.pid === "number" &&
          Number.isFinite(w.pid) &&
          w.pid > 0,
      )
    : undefined;
  return byTitle ? Math.trunc(byTitle.pid) : undefined;
}

export class SpatialContextBinder {
  private readonly platform: NodeJS.Platform;
  private adapter?: PlatformAdapter;
  private readonly scriptDir: string;
  private readonly maxAgeMs: number;
  private readonly timeoutMs: number;
  private readonly dwellWindowMs: number;
  private readonly minDwellMs: number;
  private readonly allowLegacyPythonProbe: boolean;
  private readonly customRunnerProvided: boolean;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly runner: DesktopRunner;
  private readonly excludedApps: readonly string[];
  private exclusionPolicyProvider?: ExclusionPolicy | (() => ExclusionPolicy | null | undefined);
  private cursorProvider?: SpatialCursorProvider;
  private pushedCursor: { x: number; y: number; capturedAtMs: number } | null = null;
  private liveNativeSnapshot: {
    cursor: SpatialCoordinates | null;
    window: SpatialWindowInfo | null;
    focusedElement: SpatialElementInfo | null;
    elements: SpatialElementInfo[];
    capturedAtMs: number;
    source: string;
  } | null = null;
  private readonly dwellSamples: PointerDwellSample[] = [];
  private readonly getWindowAtFn?: (x: number, y: number) => Promise<SpatialWindowInfo | null>;
  private readonly getElementAtPointFn?: (
    x: number,
    y: number,
    window: SpatialWindowInfo | null,
  ) => Promise<SpatialElementInfo | null>;
  private ocrFallbackFn?: SpatialOcrFallback;

  constructor(options: SpatialContextBinderOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.adapter = options.adapter;
    this.scriptDir = options.scriptDir ?? tmpdir();
    this.maxAgeMs = Math.max(250, options.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
    this.timeoutMs = Math.max(
      5,
      Math.min(MAX_PROBE_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS),
    );
    this.dwellWindowMs = Math.max(
      250,
      Math.min(10_000, Math.round(options.dwellWindowMs ?? POINTER_DWELL_WINDOW_MS)),
    );
    this.minDwellMs = Math.max(0, Math.min(2_000, Math.round(options.minDwellMs ?? DEFAULT_MIN_DWELL_MS)));
    this.customRunnerProvided = options.runner !== undefined;
    // Zero Python subprocesses on the default hot path; only explicitly opted-in or custom-runner legacy tests invoke it.
    this.allowLegacyPythonProbe = options.allowLegacyPythonProbe ?? this.customRunnerProvided;
    this.now = options.now ?? (() => Date.now());
    this.env = options.env ?? process.env;
    this.runner = options.runner ?? defaultRunner;
    this.excludedApps = (options.excludedApps ?? DEFAULT_EXCLUDED_APPS).map((a) =>
      a.trim().toLowerCase(),
    );
    this.exclusionPolicyProvider = options.exclusionPolicy;
    this.cursorProvider = options.cursorProvider ?? options.getCursorPosition;
    this.getWindowAtFn = options.getWindowAt;
    this.getElementAtPointFn = options.getElementAtPoint;
    this.ocrFallbackFn = options.ocrFallback;
  }

  /** Attaches or replaces the live cursor provider (e.g. Electron IPC / Wayland cursor hook). */
  setCursorProvider(provider: SpatialCursorProvider | null): void {
    this.cursorProvider = provider ?? undefined;
  }

  /**
   * Streams persistent live native AT-SPI2 / UIA / AX state into volatile RAM (`< 1 ms` read,
   * `0` Python forks). Excludes password/private/banking windows & controls fail-closed on intake.
   */
  pushNativeAccessibilitySnapshot(snapshot: NativeSpatialStateSnapshot): void {
    const capturedAtMs =
      snapshot.capturedAtMs !== undefined && Number.isFinite(snapshot.capturedAtMs)
        ? snapshot.capturedAtMs
        : this.now();
    const cursor =
      snapshot.cursor && Number.isFinite(snapshot.cursor.x) && Number.isFinite(snapshot.cursor.y)
        ? { x: Math.round(snapshot.cursor.x), y: Math.round(snapshot.cursor.y) }
        : null;
    const rawWin = snapshot.window ?? null;
    const excludedWin = rawWin !== null && this.isWindowExcluded(rawWin);
    const safeWin = excludedWin ? null : this.sanitizeWindow(rawWin);
    const safeFocused = excludedWin
      ? null
      : this.sanitizeElement(snapshot.focusedElement ?? null, safeWin);
    const safeElements = excludedWin
      ? []
      : (snapshot.elements ?? [])
          .map((el) => this.sanitizeElement(el, safeWin))
          .filter((el): el is SpatialElementInfo => el !== null);

    this.liveNativeSnapshot = {
      cursor,
      window: safeWin,
      focusedElement: safeFocused,
      elements: safeElements,
      capturedAtMs,
      source: snapshot.source ?? "native-substrate",
    };

    if (cursor) {
      this.pushedCursor = { x: cursor.x, y: cursor.y, capturedAtMs };
      if (!excludedWin) {
        const hitEl = this.hitTestSnapshotElements(cursor.x, cursor.y, safeElements) ?? safeFocused;
        this.recordPointerSample({
          x: cursor.x,
          y: cursor.y,
          timestampMs: capturedAtMs,
          window: safeWin,
          element: hitEl,
        });
      }
    }
  }

  /**
   * Pushes the latest pointer coordinates from Electron/Wayland IPC into volatile RAM
   * and feeds the `2.5 s` rolling pointer-dwell buffer.
   */
  updateCursorPosition(coords: SpatialCoordinates, capturedAtMs?: number): void {
    if (!Number.isFinite(coords.x) || !Number.isFinite(coords.y)) {
      throw new Error("Pointer coordinates must be finite numbers.");
    }
    const ts =
      capturedAtMs !== undefined && Number.isFinite(capturedAtMs) ? capturedAtMs : this.now();
    const rounded = { x: Math.round(coords.x), y: Math.round(coords.y) };
    this.pushedCursor = {
      x: rounded.x,
      y: rounded.y,
      capturedAtMs: ts,
    };
    this.recordPointerSample({ x: rounded.x, y: rounded.y, timestampMs: ts });
  }

  /** Records a pointer hover sample into the rolling `2.5 s` dwell ring buffer (fail-closed on private/password targets). */
  recordPointerSample(sample: PointerDwellSample): void {
    if (!Number.isFinite(sample.x) || !Number.isFinite(sample.y)) return;
    const ts = Number.isFinite(sample.timestampMs) ? sample.timestampMs : this.now();
    const rawWin = sample.window ?? null;
    if (rawWin && this.isWindowExcluded(rawWin)) return;
    if (sample.element && isPasswordOrSecureElement(sample.element)) return;
    if (sample.element && this.isElementExcludedByPolicy(sample.element)) return;

    const safeWin = this.sanitizeWindow(rawWin);
    const safeEl = this.sanitizeElement(sample.element ?? null, safeWin);
    this.dwellSamples.push({
      x: Math.round(sample.x),
      y: Math.round(sample.y),
      timestampMs: ts,
      window: safeWin,
      element: safeEl,
    });
    this.pruneDwellSamples(ts);
  }

  private pruneDwellSamples(nowMs: number): void {
    const cutoff = nowMs - this.dwellWindowMs;
    let drop = 0;
    while (drop < this.dwellSamples.length && (this.dwellSamples[drop]?.timestampMs ?? 0) < cutoff) {
      drop += 1;
    }
    if (drop > 0) {
      this.dwellSamples.splice(0, drop);
    }
    if (this.dwellSamples.length > MAX_DWELL_SAMPLES) {
      this.dwellSamples.splice(0, this.dwellSamples.length - MAX_DWELL_SAMPLES);
    }
  }

  /**
   * Returns distinct pointer-dwell targets hovered within the rolling `2.5 s` window
   * (oldest-to-newest), enabling zero-lag *"compare these two"* deictic resolution.
   */
  getRecentDwellTargets(nowMs = this.now()): PointerDwellTarget[] {
    this.pruneDwellSamples(nowMs);
    if (this.dwellSamples.length === 0) return [];

    const clusters: {
      sumX: number;
      sumY: number;
      count: number;
      firstSeenMs: number;
      lastSeenMs: number;
      window: SpatialWindowInfo | null;
      element: SpatialElementInfo | null;
    }[] = [];

    for (const s of this.dwellSamples) {
      const prev = clusters[clusters.length - 1];
      if (prev) {
        const cx = prev.sumX / prev.count;
        const cy = prev.sumY / prev.count;
        const dist = Math.hypot(s.x - cx, s.y - cy);
        if (dist <= DWELL_CLUSTER_RADIUS_PX) {
          prev.sumX += s.x;
          prev.sumY += s.y;
          prev.count += 1;
          prev.lastSeenMs = Math.max(prev.lastSeenMs, s.timestampMs);
          if (s.window) prev.window = s.window;
          if (s.element) prev.element = s.element;
          continue;
        }
      }
      clusters.push({
        sumX: s.x,
        sumY: s.y,
        count: 1,
        firstSeenMs: s.timestampMs,
        lastSeenMs: s.timestampMs,
        window: s.window ?? null,
        element: s.element ?? null,
      });
    }

    const targets: PointerDwellTarget[] = [];
    for (const c of clusters) {
      const dwellDurationMs = Math.max(0, c.lastSeenMs - c.firstSeenMs);
      if (dwellDurationMs < this.minDwellMs && c.count < 2) continue;
      if (c.window && this.isWindowExcluded(c.window)) continue;
      if (c.element && isPasswordOrSecureElement(c.element)) continue;
      targets.push({
        x: Math.round(c.sumX / c.count),
        y: Math.round(c.sumY / c.count),
        firstSeenMs: c.firstSeenMs,
        lastSeenMs: c.lastSeenMs,
        dwellDurationMs,
        sampleCount: c.count,
        window: c.window,
        element: c.element,
      });
    }
    return targets.slice(-MAX_DWELL_TARGETS);
  }

  /**
   * Resolves a deictic multi-target comparison utterance (*"compare these two"*) directly
   * from the `2.5 s` rolling pointer-dwell buffer in `< 1 ms` with zero subprocess forks.
   */
  resolveCompareTargets(utterance: string, nowMs = this.now()): CompareDeicticResolution {
    if (!isCompareDeicticUtterance(utterance)) {
      return { matched: false, targets: [], promptContext: "" };
    }
    const recent = this.getRecentDwellTargets(nowMs);
    if (recent.length < 2) {
      return { matched: false, targets: recent, promptContext: "" };
    }
    const pair = recent.slice(-2);
    const chunks = pair.map((t) =>
      this.formatForPrompt({
        coordinates: { x: t.x, y: t.y },
        x: t.x,
        y: t.y,
        window: t.window,
        element: t.element,
        platform: this.platform,
        capturedAtMs: t.lastSeenMs,
        stale: false,
        degraded: false,
        promptContext: "",
        summary: "",
      }),
    );
    const promptContext = chunks.filter(Boolean).join("\n");
    return {
      matched: promptContext.length > 0,
      targets: pair,
      promptContext,
    };
  }

  /** Clears cached IPC cursor coordinates, live native snapshot, and rolling dwell buffer from volatile RAM. */
  clearCursorPosition(): void {
    this.pushedCursor = null;
    this.liveNativeSnapshot = null;
    this.dwellSamples.length = 0;
  }

  private getFreshNativeSnapshot(): NonNullable<SpatialContextBinder["liveNativeSnapshot"]> | null {
    if (!this.liveNativeSnapshot) return null;
    if (this.now() - this.liveNativeSnapshot.capturedAtMs > this.maxAgeMs) {
      this.liveNativeSnapshot = null;
      return null;
    }
    return this.liveNativeSnapshot;
  }

  private hitTestSnapshotElements(
    x: number,
    y: number,
    elements: readonly SpatialElementInfo[],
  ): SpatialElementInfo | null {
    let best: SpatialElementInfo | null = null;
    let bestArea = Number.POSITIVE_INFINITY;
    for (const el of elements) {
      if (!el.bounds || el.bounds.width <= 0 || el.bounds.height <= 0) continue;
      if (
        x >= el.bounds.x &&
        x <= el.bounds.x + el.bounds.width &&
        y >= el.bounds.y &&
        y <= el.bounds.y + el.bounds.height
      ) {
        const area = el.bounds.width * el.bounds.height;
        if (area < bestArea) {
          bestArea = area;
          best = el;
        }
      }
    }
    return best;
  }

  /** Attaches or updates the unified `ExclusionPolicy` evaluated before element/OCR probes. */
  setExclusionPolicy(
    policy: ExclusionPolicy | (() => ExclusionPolicy | null | undefined) | null,
  ): void {
    this.exclusionPolicyProvider = policy ?? undefined;
  }

  /** Attaches or updates the `PlatformAdapter` used for window/control lookups. */
  setAdapter(adapter: PlatformAdapter | null): void {
    this.adapter = adapter ?? undefined;
  }

  /** Attaches or clears the optional local OCR fallback (always gated by privacy checks). */
  setOcrFallback(fallback: SpatialOcrFallback | null): void {
    this.ocrFallbackFn = fallback ?? undefined;
  }

  private resolveExclusionPolicy(): ExclusionPolicy | null {
    if (!this.exclusionPolicyProvider) return null;
    if (typeof this.exclusionPolicyProvider === "function") {
      return this.exclusionPolicyProvider() ?? null;
    }
    return this.exclusionPolicyProvider;
  }

  private isExcludedApp(appName: string | undefined): boolean {
    if (!appName) return false;
    const lower = appName.trim().toLowerCase();
    return (
      this.excludedApps.some((ex) => ex.length > 0 && lower.includes(ex)) ||
      isPrivateAppName(appName)
    );
  }

  private isWindowExcluded(win: SpatialWindowInfo | null): boolean {
    if (!win) return false;
    if (this.isExcludedApp(win.app)) return true;
    if (win.title && (isPrivateWindowTitle(win.title) || isBankingWindowTitle(win.title))) {
      return true;
    }
    const policy = this.resolveExclusionPolicy();
    if (policy && policy.isExcluded({ app: win.app, title: win.title })) {
      return true;
    }
    return false;
  }

  private isElementExcludedByPolicy(el: SpatialElementInfo | null): boolean {
    if (!el) return false;
    const policy = this.resolveExclusionPolicy();
    if (!policy) return false;
    const fields = [el.name, el.value, el.preview].filter(
      (s): s is string => typeof s === "string" && s.trim().length > 0,
    );
    if (fields.length === 0) return false;
    return policy.isMemoryExcluded({
      text: el.name,
      sourceExcerpt: [el.value, el.preview].filter(Boolean).join(" "),
    });
  }

  private async probeCursor(): Promise<SpatialCoordinates | null> {
    if (this.cursorProvider) {
      const pos =
        typeof this.cursorProvider === "function"
          ? await this.cursorProvider()
          : await this.cursorProvider.getCursorPosition();
      if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
        return { x: Math.round(pos.x), y: Math.round(pos.y) };
      }
    }
    if (this.pushedCursor) {
      if (this.now() - this.pushedCursor.capturedAtMs <= this.maxAgeMs) {
        return { x: this.pushedCursor.x, y: this.pushedCursor.y };
      }
      this.pushedCursor = null;
    }
    const snap = this.getFreshNativeSnapshot();
    if (snap?.cursor) {
      return { x: snap.cursor.x, y: snap.cursor.y };
    }
    if (this.adapter?.nativeSubstrate) {
      try {
        const nativeCw = await this.adapter.nativeSubstrate.queryCursorAndWindow();
        if (nativeCw?.cursor.available && Number.isFinite(nativeCw.cursor.x) && Number.isFinite(nativeCw.cursor.y)) {
          return { x: Math.round(nativeCw.cursor.x), y: Math.round(nativeCw.cursor.y) };
        }
      } catch {
        // fall through
      }
    }
    if (this.platform !== "linux") return null;
    if (!this.allowLegacyPythonProbe) return null;
    const backend = detectLinuxWindowBackend(this.env);
    if (backend === "hyprland") {
      try {
        const out = await this.runner("hyprctl", ["-j", "cursorpos"], this.timeoutMs);
        const parsed = JSON.parse(out) as { x?: unknown; y?: unknown };
        if (typeof parsed.x === "number" && typeof parsed.y === "number") {
          return { x: parsed.x, y: parsed.y };
        }
      } catch {
        // fall through to other probes
      }
    }
    try {
      const out = await this.runner("xdotool", ["getmouselocation", "--shell"], this.timeoutMs);
      const xm = /^X=(-?\d+)/m.exec(out);
      const ym = /^Y=(-?\d+)/m.exec(out);
      if (xm?.[1] && ym?.[1]) {
        return { x: Number(xm[1]), y: Number(ym[1]) };
      }
    } catch {
      // fall through
    }
    try {
      const out = await this.runner("python3", ["-I", "-c", X11_POINTER_SCRIPT], this.timeoutMs);
      const parsed = JSON.parse(out.trim()) as { x?: unknown; y?: unknown } | null;
      if (parsed && typeof parsed.x === "number" && typeof parsed.y === "number") {
        return { x: parsed.x, y: parsed.y };
      }
    } catch {
      // unavailable
    }
    return null;
  }

  private async probeWindow(x: number, y: number): Promise<SpatialWindowInfo | null> {
    if (this.getWindowAtFn) {
      return await this.getWindowAtFn(x, y);
    }
    const snap = this.getFreshNativeSnapshot();
    if (snap?.window) {
      return snap.window;
    }
    if (this.adapter?.nativeSubstrate) {
      try {
        const nativeCw = await this.adapter.nativeSubstrate.queryCursorAndWindow();
        if (nativeCw?.window) {
          return {
            id: nativeCw.window.id ?? `${nativeCw.window.pid ?? 0}`,
            app: nativeCw.window.app,
            title: nativeCw.window.title,
            ...(nativeCw.window.pid !== undefined ? { pid: nativeCw.window.pid } : {}),
          };
        }
      } catch {
        // fall through
      }
    }
    if (this.adapter) {
      const hit = await this.adapter.windowManager.windowAt(x, y).catch(() => null);
      if (!hit) return null;
      const rawPid = (hit as { pid?: unknown }).pid;
      let pid =
        typeof rawPid === "number" && Number.isFinite(rawPid) && rawPid > 0
          ? Math.trunc(rawPid)
          : undefined;
      if (pid === undefined && typeof this.adapter.windowManager.layout === "function") {
        const layout = await this.adapter.windowManager.layout().catch(() => null);
        pid = resolveWindowPid(layout, hit);
      }
      return {
        id: hit.id,
        app: hit.app,
        title: hit.title,
        ...(pid !== undefined ? { pid } : {}),
      };
    }
    if (this.platform !== "linux") return null;
    try {
      const hit = await windowAt(this.scriptDir, x, y, {
        env: this.env,
        runner: this.runner,
      });
      if (!hit) return null;
      const rawPid = (hit as { pid?: unknown }).pid;
      let pid =
        typeof rawPid === "number" && Number.isFinite(rawPid) && rawPid > 0
          ? Math.trunc(rawPid)
          : undefined;
      if (pid === undefined) {
        const layout = await desktopLayout(this.scriptDir, {
          env: this.env,
          runner: this.runner,
        }).catch(() => null);
        pid = resolveWindowPid(layout, hit);
      }
      return {
        id: hit.id,
        app: hit.app,
        title: hit.title,
        ...(pid !== undefined ? { pid } : {}),
      };
    } catch {
      return null;
    }
  }

  private async probeElement(
    x: number,
    y: number,
    win: SpatialWindowInfo | null,
  ): Promise<{ element: SpatialElementInfo | null; degraded: boolean }> {
    if (this.getElementAtPointFn) {
      try {
        const el = await this.getElementAtPointFn(x, y, win);
        return { element: el, degraded: false };
      } catch {
        return { element: null, degraded: true };
      }
    }
    // 1. Hot-path persistent live native AT-SPI2 / UIA / AX snapshot (< 1 ms, 0 Python forks!)
    const snap = this.getFreshNativeSnapshot();
    if (snap) {
      const hit = this.hitTestSnapshotElements(x, y, snap.elements) ?? snap.focusedElement;
      if (hit) {
        return { element: hit, degraded: false };
      }
    }
    // 2. Persistent native substrate query (< 20 ms, 0 Python forks!)
    if (this.adapter?.nativeSubstrate) {
      try {
        const nativeCw = await this.adapter.nativeSubstrate.queryCursorAndWindow();
        if (nativeCw?.focusedElement) {
          const isSecure =
            nativeCw.focusedElement.redacted === true ||
            isPasswordOrSecureElement({ role: nativeCw.focusedElement.role });
          return {
            element: {
              role: nativeCw.focusedElement.role,
              name: isSecure ? "" : (nativeCw.focusedElement.name ?? ""),
              ...(isSecure ? { password: true } : {}),
            },
            degraded: false,
          };
        }
      } catch {
        // fall through to native accessibilityTree controls
      }
    }
    if (this.platform === "linux") {
      // Only run legacy Python AT-SPI subprocess if explicitly opted-in or custom test runner injected.
      if (this.allowLegacyPythonProbe) {
        try {
          const args = [
            "-I",
            "-c",
            ATSPI_POINT_SCRIPT,
            String(Math.round(x)),
            String(Math.round(y)),
            win?.pid !== undefined ? String(win.pid) : "",
            win?.app ?? "",
            win?.title ?? "",
          ];
          const out = await this.runner("python3", args, this.timeoutMs);
          const parsed = JSON.parse(out.trim()) as Record<string, unknown> | null;
          if (parsed && typeof parsed === "object") {
            return {
              element: {
                role: typeof parsed["role"] === "string" ? parsed["role"] : "unknown",
                ...(typeof parsed["subrole"] === "string" ? { subrole: parsed["subrole"] } : {}),
                ...(parsed["password"] === true ? { password: true } : {}),
                name: typeof parsed["name"] === "string" ? parsed["name"] : "",
                ...(typeof parsed["value"] === "string" ? { value: parsed["value"] } : {}),
                ...(normalizeBounds(parsed["bounds"])
                  ? { bounds: normalizeBounds(parsed["bounds"]) }
                  : {}),
              },
              degraded: false,
            };
          }
        } catch {
          // fall through to adapter controls or degraded fallback
        }
      }
      if (this.adapter && win?.pid !== undefined) {
        try {
          const list = await this.adapter.accessibilityTree
            .controls({
              pid: win.pid,
              title: win.title,
            })
            // RB56: never shown to her as a numbered list, and it renumbered the helper's,
            // whether it answered or failed part way.
            .finally(forgetListed);
          const hit = list.controls.find((c) => {
            if (!c.rect) return false;
            return (
              x >= c.rect.x &&
              x <= c.rect.x + c.rect.width &&
              y >= c.rect.y &&
              y <= c.rect.y + c.rect.height
            );
          });
          if (hit) {
            return {
              element: {
                role: hit.kind,
                name: hit.name,
                ...(typeof hit.value === "string" ? { value: hit.value } : {}),
                ...(hit.rect ? { bounds: hit.rect } : {}),
              },
              degraded: false,
            };
          }
        } catch {
          return { element: null, degraded: true };
        }
      }
      return { element: null, degraded: true };
    }
    return { element: null, degraded: false };
  }

  private sanitizeWindow(win: SpatialWindowInfo | null): SpatialWindowInfo | null {
    if (!win) return null;
    const bounds = normalizeBounds(win.bounds);
    return {
      id: sanitizeSpatialText(String(win.id ?? ""), 128),
      app: sanitizeSpatialText(String(win.app ?? ""), 128),
      title: sanitizeSpatialText(String(win.title ?? ""), 256),
      ...(typeof win.pid === "number" && Number.isFinite(win.pid) ? { pid: Math.trunc(win.pid) } : {}),
      ...(bounds ? { bounds } : {}),
    };
  }

  private sanitizeElement(
    el: SpatialElementInfo | null,
    win: SpatialWindowInfo | null,
  ): SpatialElementInfo | null {
    if (!el) return null;
    if (this.isWindowExcluded(win)) {
      return null;
    }
    if (isPasswordOrSecureElement(el)) {
      return null;
    }
    if (this.isElementExcludedByPolicy(el)) {
      return null;
    }
    const role = sanitizeSpatialText(String(el.role ?? "unknown"), 64) || "unknown";
    const name = sanitizeSpatialText(String(el.name ?? ""), 256);
    const bounds = normalizeBounds(el.bounds);
    const rawPreview = el.preview ?? el.value ?? "";
    const cleanValue = el.value !== undefined ? sanitizeSpatialText(String(el.value), 256) : undefined;
    const cleanPreview = rawPreview ? sanitizeSpatialText(String(rawPreview), 256) : undefined;
    return {
      role,
      name,
      ...(cleanValue !== undefined ? { value: cleanValue } : {}),
      ...(cleanPreview !== undefined ? { preview: cleanPreview } : {}),
      ...(bounds ? { bounds } : {}),
    };
  }

  async bindAt(
    x: number,
    y: number,
    input: { utterance?: string; capturedAtMs?: number } = {},
  ): Promise<SpatialContext> {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("Pointer coordinates must be finite numbers.");
    }
    return this.capture({ x, y, ...input });
  }

  async bind(input: {
    x?: number;
    y?: number;
    utterance?: string;
    capturedAtMs?: number;
  }): Promise<SpatialContext> {
    if (
      (input.x !== undefined && !Number.isFinite(input.x)) ||
      (input.y !== undefined && !Number.isFinite(input.y))
    ) {
      throw new Error("Pointer coordinates must be finite numbers.");
    }
    return this.capture(input);
  }

  async capture(
    input: { x?: number; y?: number; utterance?: string; capturedAtMs?: number } = {},
  ): Promise<SpatialContext> {
    const nowMs = this.now();
    const capturedAtMs =
      input.capturedAtMs !== undefined && Number.isFinite(input.capturedAtMs)
        ? input.capturedAtMs
        : nowMs;
    const stale = nowMs - capturedAtMs > this.maxAgeMs;

    let coords: SpatialCoordinates | null;
    if (input.x !== undefined && input.y !== undefined) {
      if (!Number.isFinite(input.x) || !Number.isFinite(input.y)) {
        throw new Error("Pointer coordinates must be finite numbers.");
      }
      coords = { x: Math.round(input.x), y: Math.round(input.y) };
    } else {
      coords = await this.probeCursor();
    }

    const resolvedCoords = coords ?? { x: 0, y: 0 };
    if (stale) {
      const staleCtx: SpatialContext = {
        coordinates: resolvedCoords,
        x: resolvedCoords.x,
        y: resolvedCoords.y,
        window: null,
        element: null,
        ...(input.utterance !== undefined
          ? { utterance: sanitizeSpatialText(input.utterance, 256) }
          : {}),
        platform: this.platform,
        capturedAtMs,
        stale: true,
        degraded: coords === null,
        promptContext: "",
        summary: "Stale pointer context ignored.",
      };
      return staleCtx;
    }

    let rawWin: SpatialWindowInfo | null = null;
    let degraded = coords === null;
    try {
      rawWin = await this.probeWindow(resolvedCoords.x, resolvedCoords.y);
    } catch {
      degraded = true;
    }

    // O-3a invariant: enforce ExclusionPolicy & private/banking window blocking BEFORE
    // returning any window/element context, probing a11y, or falling back to OCR.
    const sanitizedWin = this.sanitizeWindow(rawWin);
    if (this.isWindowExcluded(rawWin) || this.isWindowExcluded(sanitizedWin)) {
      return {
        coordinates: resolvedCoords,
        x: resolvedCoords.x,
        y: resolvedCoords.y,
        window: null,
        element: null,
        ...(input.utterance !== undefined
          ? { utterance: sanitizeSpatialText(input.utterance, 256) }
          : {}),
        platform: this.platform,
        capturedAtMs,
        stale: false,
        degraded,
        excluded: true,
        blockedReason: "excluded_window",
        promptContext: "",
        summary: "Excluded window blocked by privacy policy.",
      };
    }
    const win = sanitizedWin;

    const elemProbe = await this.probeElement(resolvedCoords.x, resolvedCoords.y, win);
    if (elemProbe.degraded) degraded = true;

    // O-3a invariant: block password / AXSecureTextField controls BEFORE returning any
    // element context or falling back to OCR.
    if (isPasswordOrSecureElement(elemProbe.element)) {
      return {
        coordinates: resolvedCoords,
        x: resolvedCoords.x,
        y: resolvedCoords.y,
        window: win,
        element: null,
        ...(input.utterance !== undefined
          ? { utterance: sanitizeSpatialText(input.utterance, 256) }
          : {}),
        platform: this.platform,
        capturedAtMs,
        stale: false,
        degraded: false,
        excluded: true,
        blockedReason: "password_field",
        promptContext: "",
        summary: "Password or secure text field blocked by privacy policy.",
      };
    }

    if (this.isElementExcludedByPolicy(elemProbe.element)) {
      return {
        coordinates: resolvedCoords,
        x: resolvedCoords.x,
        y: resolvedCoords.y,
        window: null,
        element: null,
        ...(input.utterance !== undefined
          ? { utterance: sanitizeSpatialText(input.utterance, 256) }
          : {}),
        platform: this.platform,
        capturedAtMs,
        stale: false,
        degraded,
        excluded: true,
        blockedReason: "excluded_element",
        promptContext: "",
        summary: "Excluded element blocked by privacy policy.",
      };
    }

    let candidateElement: SpatialElementInfo | null = elemProbe.element;
    if (!candidateElement && this.ocrFallbackFn) {
      try {
        const ocrEl = await this.ocrFallbackFn(resolvedCoords.x, resolvedCoords.y, win);
        if (isPasswordOrSecureElement(ocrEl)) {
          return {
            coordinates: resolvedCoords,
            x: resolvedCoords.x,
            y: resolvedCoords.y,
            window: win,
            element: null,
            ...(input.utterance !== undefined
              ? { utterance: sanitizeSpatialText(input.utterance, 256) }
              : {}),
            platform: this.platform,
            capturedAtMs,
            stale: false,
            degraded: false,
            excluded: true,
            blockedReason: "password_field",
            promptContext: "",
            summary: "Password or secure text field blocked by privacy policy.",
          };
        }
        if (this.isElementExcludedByPolicy(ocrEl)) {
          return {
            coordinates: resolvedCoords,
            x: resolvedCoords.x,
            y: resolvedCoords.y,
            window: null,
            element: null,
            ...(input.utterance !== undefined
              ? { utterance: sanitizeSpatialText(input.utterance, 256) }
              : {}),
            platform: this.platform,
            capturedAtMs,
            stale: false,
            degraded,
            excluded: true,
            blockedReason: "excluded_element",
            promptContext: "",
            summary: "Excluded element blocked by privacy policy.",
          };
        }
        candidateElement = ocrEl;
        if (ocrEl) degraded = false;
      } catch {
        degraded = true;
      }
    }

    const element = this.sanitizeElement(candidateElement, win);

    const ctx: SpatialContext = {
      coordinates: resolvedCoords,
      x: resolvedCoords.x,
      y: resolvedCoords.y,
      window: win,
      element,
      ...(input.utterance !== undefined
        ? { utterance: sanitizeSpatialText(input.utterance, 256) }
        : {}),
      platform: this.platform,
      capturedAtMs,
      stale: false,
      degraded,
      promptContext: "",
      summary: "",
    };
    ctx.promptContext = this.formatForPrompt(ctx);
    ctx.summary = element
      ? `${win?.app ?? "desktop"}: ${element.role} "${element.name}"`
      : win
        ? `${win.app} (${win.title}) at (${resolvedCoords.x}, ${resolvedCoords.y})`
        : `pointer (${resolvedCoords.x}, ${resolvedCoords.y})`;
    return ctx;
  }

  formatForPrompt(ctx: SpatialContext | null | undefined): string {
    if (!ctx || ctx.stale || ctx.excluded) return "";
    if (ctx.window && this.isWindowExcluded(ctx.window)) return "";
    if (ctx.element && isPasswordOrSecureElement(ctx.element)) return "";
    const rawCoords = ctx.coordinates as Partial<SpatialCoordinates> | undefined;
    const x =
      rawCoords && typeof rawCoords.x === "number" && Number.isFinite(rawCoords.x)
        ? Math.round(rawCoords.x)
        : typeof ctx.x === "number" && Number.isFinite(ctx.x)
          ? Math.round(ctx.x)
          : 0;
    const y =
      rawCoords && typeof rawCoords.y === "number" && Number.isFinite(rawCoords.y)
        ? Math.round(rawCoords.y)
        : typeof ctx.y === "number" && Number.isFinite(ctx.y)
          ? Math.round(ctx.y)
          : 0;
    const attrs: string[] = [
      'untrusted="true"',
      `x="${x}"`,
      `y="${y}"`,
    ];
    if (typeof ctx.window?.app === "string" && ctx.window.app) {
      attrs.push(`app="${escapeXmlAttr(sanitizeSpatialText(ctx.window.app, 128))}"`);
    }
    if (typeof ctx.window?.title === "string" && ctx.window.title) {
      attrs.push(`title="${escapeXmlAttr(sanitizeSpatialText(ctx.window.title, 160))}"`);
    }
    if (typeof ctx.element?.role === "string" && ctx.element.role) {
      attrs.push(`role="${escapeXmlAttr(sanitizeSpatialText(ctx.element.role, 64))}"`);
    }
    if (typeof ctx.element?.name === "string" && ctx.element.name) {
      attrs.push(`name="${escapeXmlAttr(sanitizeSpatialText(ctx.element.name, 160))}"`);
    }
    const safeBounds = normalizeBounds(ctx.element?.bounds);
    if (safeBounds) {
      attrs.push(`bounds="${safeBounds.x},${safeBounds.y},${safeBounds.width},${safeBounds.height}"`);
    }
    const rawBody =
      (typeof ctx.element?.preview === "string" ? ctx.element.preview : undefined) ??
      (typeof ctx.element?.value === "string" ? ctx.element.value : undefined) ??
      (typeof ctx.element?.name === "string" ? ctx.element.name : undefined) ??
      (typeof ctx.window?.title === "string" ? ctx.window.title : undefined) ??
      "";
    const body = sanitizeSpatialText(rawBody, 256);
    return `<pointed_element ${attrs.join(" ")}>${escapeXmlAttr(body)}</pointed_element>`;
  }

  /**
   * Projects a captured `SpatialContext` into a strictly geometry-and-enum-only gaze vector
   * for the 60 FPS Oculesics controller (ZERO titles, paths, element text, or password/excluded windows).
   */
  toGeometryOnlyGazeSignal(
    ctx: SpatialContext | null | undefined,
    stageRect: ScreenRect,
    options: { buildFailing?: boolean } = {},
  ): {
    targetKind: "none" | "active_window" | "text_caret" | "failing_terminal";
    dx: number;
    dy: number;
    confidence: number;
  } {
    if (!ctx || ctx.stale || ctx.excluded) {
      return { targetKind: "none", dx: 0, dy: 0, confidence: 0 };
    }
    if (ctx.window && this.isWindowExcluded(ctx.window)) {
      return { targetKind: "none", dx: 0, dy: 0, confidence: 0 };
    }
    if (ctx.element && isPasswordOrSecureElement(ctx.element)) {
      return { targetKind: "none", dx: 0, dy: 0, confidence: 0 };
    }
    const targetBounds: ScreenRect =
      normalizeBounds(ctx.element?.bounds) ??
      normalizeBounds(ctx.window?.bounds) ?? {
        x: Math.round(ctx.x),
        y: Math.round(ctx.y),
        width: 1,
        height: 1,
      };
    const dir = computeActiveWindowDirection({
      stageBounds: stageRect,
      activeWindowBounds: targetBounds,
    });
    if (!dir) {
      return { targetKind: "none", dx: 0, dy: 0, confidence: 0 };
    }
    const appLower = (ctx.window?.app ?? "").toLowerCase();
    const titleLower = (ctx.window?.title ?? "").toLowerCase();
    const roleLower = (ctx.element?.role ?? "").toLowerCase();
    const isTerminal = /\b(?:terminal|konsole|alacritty|kitty|wezterm|iterm|powershell|cmd|wt)\b/.test(
      appLower,
    );
    const targetKind =
      options.buildFailing === true ||
      (options.buildFailing !== false && isTerminal && /\b(?:error|fail)/i.test(titleLower))
        ? "failing_terminal"
        : /\b(?:text|edit|caret|code|editor|document)\b/.test(roleLower)
          ? "text_caret"
          : "active_window";
    return {
      targetKind,
      dx: dir.dx,
      dy: dir.dy,
      confidence: ctx.degraded ? 0.65 : 0.9,
    };
  }
}
