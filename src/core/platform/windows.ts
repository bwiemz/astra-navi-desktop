import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  assertAntiCheatBoundary,
  findProtectedGameTarget,
  type AntiCheatBoundaryGuard,
} from "../antiCheatGuard.ts";
import type { DesktopLayout, MediaAction, NowPlaying, WindowAction, WindowDetail } from "../desktop.ts";
import type { Control, HandsAbilities } from "../hands.ts";
import type { MonitorChild } from "../notices.ts";
import { windowsSystemProgram } from "../windowsPrograms.ts";
import type { PlatformAdapter, PlatformAudioStream, PlatformGpuVramStatus } from "./adapter.ts";
import {
  NativeSubstrateSupervisor,
  type NativeCursorAndWindowResult,
  type NativeMediaStateResult,
  type NativeSubstrateAdapterConfig,
  type NativeSubstrateProbe,
} from "./nativeSubstrate.ts";

/** Validates Win32 window enumeration JSON produced by `win_hands.ps1 layout`. */
export function parseWin32WindowsJson(raw: string): DesktopLayout {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const width = typeof parsed["width"] === "number" && parsed["width"] > 0 ? parsed["width"] : 1920;
  const height =
    typeof parsed["height"] === "number" && parsed["height"] > 0 ? parsed["height"] : 1080;
  const list = Array.isArray(parsed["windows"]) ? parsed["windows"] : [];
  const windows: WindowDetail[] = [];

  const orderTold = list.some(
    (w) => typeof (w as Record<string, unknown> | null)?.["order"] === "number",
  );

  for (const [index, item] of list.entries()) {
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
    const x = typeof w["x"] === "number" ? w["x"] : 0;
    const y = typeof w["y"] === "number" ? w["y"] : 0;
    const winW = typeof w["width"] === "number" ? w["width"] : 0;
    const winH = typeof w["height"] === "number" ? w["height"] : 0;
    if (winW <= 0 || winH <= 0) continue;
    windows.push({
      id: w["id"],
      title: w["title"].slice(0, 160),
      app: w["app"],
      active: w["active"] === true,
      minimized: w["minimized"] === true,
      pid: w["pid"],
      fullScreen: w["fullScreen"] === true,
      dialog: w["dialog"] === true,
      // Both helpers list the windows as `EnumWindows` hands them out: the topmost first.
      ...(typeof w["order"] === "number"
        ? { order: w["order"] }
        : orderTold
          ? {}
          : { order: list.length - index }),
      // Game and driver overlays are in that list too, often as big as the screen, and a terminal
      // may be see-through while it is in use. The helper tells them apart; without its word only
      // the window in use certainly hides what it covers.
      ...(w["seeThrough"] === false || (w["active"] === true && w["seeThrough"] !== true)
        ? {}
        : { mayBeSeeThrough: true as const }),
      ...(typeof w["dpiScale"] === "number" && Number.isFinite(w["dpiScale"])
        ? { dpiScale: w["dpiScale"] }
        : {}),
      x,
      y,
      width: winW,
      height: winH,
    });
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
    stackingOrderReliable: true,
  };
}

/** Validates UI Automation (UIA) control JSON produced by `win_hands.ps1 controls`. */
export function parseUiaControlsJson(raw: string): Control[] {
  const parsed = JSON.parse(raw) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as Record<string, unknown>)["controls"])
      ? ((parsed as Record<string, unknown>)["controls"] as unknown[])
      : [];

  const controls: Control[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (typeof item !== "object" || item === null) continue;
    const c = item as Record<string, unknown>;
    if (typeof c["kind"] !== "string" || typeof c["name"] !== "string") continue;
    const n = typeof c["n"] === "number" ? c["n"] : i + 1;
    const rectRaw = c["rect"] as Record<string, unknown> | undefined;
    const hasRect =
      rectRaw &&
      typeof rectRaw["x"] === "number" &&
      typeof rectRaw["y"] === "number" &&
      typeof rectRaw["width"] === "number" &&
      typeof rectRaw["height"] === "number" &&
      rectRaw["width"] > 0 &&
      rectRaw["height"] > 0;

    controls.push({
      n,
      kind: c["kind"],
      name: c["name"],
      ...(typeof c["value"] === "string" ? { value: c["value"] } : {}),
      ...(typeof c["on"] === "boolean" ? { on: c["on"] } : {}),
      ...(typeof c["selected"] === "boolean" ? { selected: c["selected"] } : {}),
      ...(typeof c["greyed"] === "boolean" ? { greyed: c["greyed"] } : {}),
      ...(typeof c["focused"] === "boolean" ? { focused: c["focused"] } : {}),
      ...(typeof c["hidden"] === "boolean" ? { hidden: c["hidden"] } : {}),
      ...(hasRect
        ? {
            rect: {
              x: Math.round(rectRaw["x"] as number),
              y: Math.round(rectRaw["y"] as number),
              width: Math.round(rectRaw["width"] as number),
              height: Math.round(rectRaw["height"] as number),
            },
          }
        : {}),
    });
  }
  return controls;
}

/** Parses GPU VRAM JSON produced by `win_hands.ps1 gpu-vram` / `game-state`. */
export function parseWin32GpuVramJson(raw: string): PlatformGpuVramStatus | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null") return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  const totalBytes = Number(obj["totalBytes"] ?? obj["vramTotalBytes"]);
  const freeBytes = Number(obj["freeBytes"] ?? obj["vramFreeBytes"]);
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  const sourceRaw = obj["source"] ?? obj["vramSource"];
  const source: PlatformGpuVramStatus["source"] =
    sourceRaw === "nvml" || sourceRaw === "dxgi" ? sourceRaw : "unknown";
  const util = Number(obj["utilizationPercent"]);
  return {
    totalBytes: Math.round(totalBytes),
    freeBytes: Number.isFinite(freeBytes) && freeBytes >= 0 ? Math.round(freeBytes) : 0,
    ...(Number.isFinite(util) ? { utilizationPercent: util } : {}),
    source,
  };
}

/** Windows shell, compositor, and system host processes that are never games. */
const WINDOWS_IGNORED_GAME_PROCESSES = new Set([
  "shellhost",
  "shellexperiencehost",
  "startmenuexperiencehost",
  "searchhost",
  "searchapp",
  "textinputhost",
  "lockapp",
  "dwm",
  "explorer",
  "applicationframehost",
  "systemsettings",
  "widgets",
  "widgetservice",
  "screenclippinghost",
  "sihost",
  "csrss",
  "winlogon",
  "runtimebroker",
  "ctfmon",
  "taskhostw",
  "dllhost",
  "conhost",
  "windowsterminal",
  "openconsole",
  "nvcontainer",
  "nvdisplay.container",
  "electron",
  "astra navi desktop",
  "app",
  "idle",
  "system",
]);

/** Apps that often trigger QUNS_BUSY (e.g. fullscreen browser video or IDE) without being games. */
const WINDOWS_NON_GAME_BUSY_APPS = new Set([
  "chrome",
  "msedge",
  "firefox",
  "brave",
  "opera",
  "vivaldi",
  "discord",
  "vesktop",
  "code",
  "powershell",
  "pwsh",
  "cmd",
  "vlc",
  "mpv",
]);

function cleanWinProcessStem(processName: string | undefined): string {
  if (!processName) return "";
  const base = processName.split(/[\\/]/).pop() ?? processName;
  return base.trim().toLowerCase().replace(/\.exe$/i, "");
}

/** True when a Windows process reported alongside QUNS state is a system/shell component, not a game. */
export function isIgnoredWindowsGameProcess(processName: string | undefined): boolean {
  const stem = cleanWinProcessStem(processName);
  return stem !== "" && WINDOWS_IGNORED_GAME_PROCESSES.has(stem);
}

/** Parses Windows `SHQueryUserNotificationState` result into full-screen game status + optional VRAM telemetry. */
export function parseQunsState(raw: string): {
  fullscreenGame: boolean;
  state: string;
  processName?: string;
  vram?: PlatformGpuVramStatus;
} {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const state = String(obj["state"] ?? "");
      const code = Number(obj["code"]);
      const processName =
        typeof obj["process"] === "string" && obj["process"].trim() ? obj["process"].trim() : undefined;
      const isD3dFullscreen = state === "QUNS_RUNNING_D3D_FULL_SCREEN" || code === 3;
      const isBusy = state === "QUNS_BUSY" || code === 2;
      let fullscreenGame = isD3dFullscreen || isBusy;
      if (fullscreenGame && isIgnoredWindowsGameProcess(processName)) {
        fullscreenGame = false;
      } else if (isBusy && !isD3dFullscreen) {
        const stem = cleanWinProcessStem(processName);
        if (!stem || WINDOWS_NON_GAME_BUSY_APPS.has(stem)) {
          fullscreenGame = false;
        }
      }
      const vram = parseWin32GpuVramJson(trimmed);
      return {
        fullscreenGame,
        state: state || String(code),
        ...(processName ? { processName } : {}),
        ...(vram ? { vram } : {}),
      };
    } catch {
      return { fullscreenGame: false, state: "UNKNOWN" };
    }
  }
  const fullscreenGame =
    trimmed === "QUNS_RUNNING_D3D_FULL_SCREEN" || trimmed === "QUNS_BUSY" || trimmed === "3" || trimmed === "2";
  return { fullscreenGame, state: trimmed || "UNKNOWN" };
}

/** Converts normalized `[0..1]` coordinates into DPI-aware virtual screen pixel coordinates. */
export function normalizeDpiCoords(
  nx: number,
  ny: number,
  layout: Pick<DesktopLayout, "width" | "height">,
  dpiScale = 1,
): { x: number; y: number } {
  const safeScale = Number.isFinite(dpiScale) && dpiScale > 0 ? dpiScale : 1;
  const cx = Math.max(0, Math.min(1, nx));
  const cy = Math.max(0, Math.min(1, ny));
  return {
    x: Math.round(cx * layout.width * safeScale),
    y: Math.round(cy * layout.height * safeScale),
  };
}

/** Maps physical virtual-desktop pixel coordinates (supporting negative multi-monitor origins) into Win32 SendInput `[0..65535]`. */
export function toVirtualDeskCoords(
  xPx: number,
  yPx: number,
  virtualBounds: { left: number; top: number; width: number; height: number },
): { dx: number; dy: number } {
  const vw = Math.max(1, virtualBounds.width);
  const vh = Math.max(1, virtualBounds.height);
  const rawX = Math.round(((xPx - virtualBounds.left) * 65535) / vw);
  const rawY = Math.round(((yPx - virtualBounds.top) * 65535) / vh);
  return {
    dx: Math.max(0, Math.min(65535, rawX)),
    dy: Math.max(0, Math.min(65535, rawY)),
  };
}

/** Enforces foreground/top-window check before Win32 `SendInput` dispatch. */
export function verifyTopWindowBeforeInput(
  expectedWindowId: string,
  topWindow: { id: string } | null,
): boolean {
  return topWindow !== null && topWindow.id === expectedWindowId;
}

export interface WinWorkerRpcResponse {
  id?: unknown;
  ok?: unknown;
  data?: unknown;
  error?: unknown;
}

export interface PersistentWinWorkerOptions {
  command: string;
  args: readonly string[];
  requestTimeoutMs?: number;
  /**
   * More time, beyond `requestTimeoutMs`, for a request to a worker that has not answered yet:
   * its first request pays for its start (PowerShell's, and the script's compile). 20 s.
   */
  startAllowanceMs?: number;
  maxLineBytes?: number;
  spawnProcess?: (
    command: string,
    args: readonly string[],
    options: { stdio: ["pipe", "pipe", "pipe"] },
  ) => ChildProcess;
}

interface WinWorkerRequest {
  id: string;
  verb: string;
  line: string;
  /** When its answer stops being of use to anyone, by `Date.now()`. */
  usefulUntil?: number;
  /** When it is given up, by `Date.now()`, unless a helper that does answer has it by then. */
  failsAt: number;
  resolve: (value: string) => void;
  reject: (error: Error) => void;
}

/** Requests that change nothing on the desktop, so they may be sent late or to another helper. */
const READING_VERBS: ReadonlySet<string> = new Set([
  "layout",
  "window-at",
  "controls",
  "capture",
  "clipboard-read",
  "volume-get",
]);

/**
 * Keeps a single stdio worker process alive (`win-hands.exe --serve` or `win_hands.ps1 -Serve`)
 * and sends it newline-delimited JSON-RPC calls, to avoid process spawn overhead on every action.
 */
export class PersistentWinWorker {
  private readonly command: string;
  private readonly args: readonly string[];
  private readonly requestTimeoutMs: number;
  private readonly startAllowanceMs: number;
  private readonly maxLineBytes: number;
  private readonly spawnProcess: NonNullable<PersistentWinWorkerOptions["spawnProcess"]>;
  private child: ChildProcess | null = null;
  /** The worker that has answered at least once: started, so its requests get no allowance. */
  private answeredBy: ChildProcess | null = null;
  private disposed = false;
  private seq = 0;
  private lineBuffer = "";
  /** The request the helper is working on. It takes one at a time, so the others wait here. */
  private current: (WinWorkerRequest & { timer: NodeJS.Timeout }) | null = null;
  private waiting: WinWorkerRequest[] = [];

  constructor(options: PersistentWinWorkerOptions) {
    this.command = options.command;
    this.args = options.args;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.startAllowanceMs = options.startAllowanceMs ?? 20_000;
    this.maxLineBytes = options.maxLineBytes ?? 4 * 1024 * 1024;
    this.spawnProcess =
      options.spawnProcess ??
      ((command, args, opts) => spawn(command, [...args], { ...opts, windowsHide: true }));
  }

  private ensureStarted(): ChildProcess {
    if (this.disposed) throw new Error("Persistent Windows worker has been disposed.");
    if (this.child) {
      if (!this.child.killed && this.child.exitCode === null) return this.child;
      this.lose(this.child, "Windows persistent worker is gone.");
    }

    const proc = this.spawnProcess(this.command, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = proc;
    this.lineBuffer = "";

    proc.stdin?.on("error", () => undefined);
    proc.stdout?.on("error", () => undefined);
    proc.stderr?.on("error", () => undefined);
    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk: string) => {
      if (this.child !== proc) return;
      this.lineBuffer += chunk;
      if (this.lineBuffer.length > this.maxLineBytes) {
        this.lineBuffer = "";
        this.lose(proc, "Windows persistent worker exceeded maximum response size.");
        proc.kill();
        this.sendNext();
        return;
      }
      for (let nl = this.lineBuffer.indexOf("\n"); nl !== -1; nl = this.lineBuffer.indexOf("\n")) {
        const rawLine = this.lineBuffer.slice(0, nl).trim();
        this.lineBuffer = this.lineBuffer.slice(nl + 1);
        if (!rawLine) continue;
        let parsed: WinWorkerRpcResponse;
        try {
          parsed = JSON.parse(rawLine) as WinWorkerRpcResponse;
        } catch {
          continue;
        }
        this.answeredBy = proc;
        const id = typeof parsed.id === "string" ? parsed.id : String(parsed.id ?? "");
        const request = this.current;
        if (!request || request.id !== id) continue;
        clearTimeout(request.timer);
        this.current = null;
        if (parsed.ok === true) {
          request.resolve(typeof parsed.data === "string" ? parsed.data : JSON.stringify(parsed.data ?? ""));
        } else {
          request.reject(new Error(typeof parsed.error === "string" ? parsed.error : "Windows worker error."));
        }
        this.sendNext();
      }
    });

    const stderrTail: string[] = [];
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk: string) => {
      if (stderrTail.length < 10) stderrTail.push(chunk.slice(0, 500));
    });

    proc.on("error", (err) => {
      this.lose(proc, err.message || "Windows worker failed to start.");
      this.sendNext();
    });
    proc.on("exit", (code, signal) => {
      const detail = stderrTail.join("").trim();
      this.lose(
        proc,
        detail ||
          `Windows persistent worker exited unexpectedly (${signal ?? `code ${code ?? "unknown"}`}).`,
      );
      this.sendNext();
    });

    return proc;
  }

  /**
   * The helper is gone: what it was working on has failed. Requests that wait are still sent to
   * the next one if they only read; a click or a key press belongs to the moment it was asked for.
   */
  private lose(proc: ChildProcess, reason: string): void {
    if (this.child !== proc) return;
    this.child = null;
    const failed: WinWorkerRequest[] = [];
    if (this.current) {
      clearTimeout(this.current.timer);
      failed.push(this.current);
      this.current = null;
    }
    failed.push(...this.waiting.filter((request) => !READING_VERBS.has(request.verb)));
    this.waiting = this.waiting.filter((request) => READING_VERBS.has(request.verb));
    for (const request of failed) request.reject(new Error(reason));
  }

  /** Hands the helper the next request, unless it is still working on one. */
  private sendNext(): void {
    while (!this.current && !this.disposed) {
      const request = this.waiting.shift();
      if (!request) return;
      if (Date.now() >= Math.min(request.usefulUntil ?? Infinity, request.failsAt)) {
        request.reject(new Error(`Windows helper was busy too long for ${request.verb}.`));
        continue;
      }
      let proc: ChildProcess;
      try {
        proc = this.ensureStarted();
      } catch (err) {
        request.reject(err instanceof Error ? err : new Error(String(err)));
        continue;
      }
      this.send(request, proc);
    }
  }

  private send(request: WinWorkerRequest, proc: ChildProcess): void {
    // A worker still starting answers its first request late. Timed out at the usual limit, it
    // was killed while starting, and the next request started another: on a busy Windows PC with
    // a fresh profile the script took some 10 s to start, so no request was ever answered.
    const timeoutMs =
      this.answeredBy === proc
        ? this.requestTimeoutMs
        : Math.min(this.requestTimeoutMs + this.startAllowanceMs, request.failsAt - Date.now());
    const timer = setTimeout(() => {
      this.lose(proc, `Windows helper timed out on ${request.verb}.`);
      proc.kill();
      this.sendNext();
    }, timeoutMs);
    this.current = { ...request, timer };
    const notSent = (err: Error): void => {
      if (this.current?.id !== request.id) return;
      this.lose(proc, err.message);
      proc.kill();
      this.sendNext();
    };
    try {
      proc.stdin?.write(request.line, "utf8", (err) => {
        if (err) notSent(err);
      });
    } catch (err) {
      notSent(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * Asks the helper. `withinMs` is how long the answer is of use: a request still waiting for its
   * turn when that has passed is dropped, so that the ones after it do not wait for it as well.
   * Any request is given up once a helper that hung and the start of another have had their time:
   * where each new helper hangs as well, the requests that wait fail together, not one by one.
   */
  call(verb: string, payload: unknown, withinMs?: number): Promise<string> {
    this.ensureStarted();
    const id = `w-${++this.seq}`;
    const line = `${JSON.stringify({ id, verb, payload: payload ?? {} })}\n`;
    return new Promise<string>((resolve, reject) => {
      this.waiting.push({
        id,
        verb,
        line,
        resolve,
        reject,
        ...(withinMs !== undefined ? { usefulUntil: Date.now() + withinMs } : {}),
        failsAt: Date.now() + 2 * this.requestTimeoutMs + this.startAllowanceMs,
      });
      this.sendNext();
    });
  }

  isRunning(): boolean {
    return this.child !== null && !this.child.killed && this.child.exitCode === null;
  }

  dispose(): void {
    this.disposed = true;
    const proc = this.child;
    this.child = null;
    if (this.current) clearTimeout(this.current.timer);
    const left = [...(this.current ? [this.current] : []), ...this.waiting];
    this.current = null;
    this.waiting = [];
    for (const request of left) request.reject(new Error("Windows worker disposed."));
    if (proc && !proc.killed) {
      try {
        proc.stdin?.destroy();
      } catch {
        // ignore already-closed pipe on Windows teardown
      }
      proc.kill();
    }
  }
}

export function resolveNativeWinHandsBinary(
  scriptPath: string,
  explicitPath?: string,
  checkExists: (path: string) => boolean = existsSync,
  resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
): string | null {
  const candidates = [
    explicitPath,
    process.env["ASTRA_NAVI_WIN_HANDS_BIN"],
    join(dirname(scriptPath), "win-hands-native", "win-hands.exe"),
    join(dirname(scriptPath), "win-hands-native", "bin", "win-hands.exe"),
    join(dirname(scriptPath), "win-hands-native", "bin", "Release", "net9.0", "win-x64", "publish", "win-hands.exe"),
    ...(resourcesPath
      ? [
          join(resourcesPath, "hands", "win-hands-native", "win-hands.exe"),
          join(resourcesPath, "hands", "win-hands-native", "bin", "win-hands.exe"),
          join(
            resourcesPath,
            "hands",
            "win-hands-native",
            "bin",
            "Release",
            "net9.0",
            "win-x64",
            "publish",
            "win-hands.exe",
          ),
        ]
      : []),
  ].filter((p): p is string => typeof p === "string" && p.length > 0);
  return candidates.find((candidate) => checkExists(candidate)) ?? null;
}

export const WINDOWS_CAPTURE_MIN_RATE = 8_000;
export const WINDOWS_CAPTURE_MAX_RATE = 48_000;
export const WINDOWS_CAPTURE_DEFAULT_RATE = 16_000;
export const WINDOWS_CAPTURE_MIN_CHANNELS = 1;
export const WINDOWS_CAPTURE_MAX_CHANNELS = 2;
export const WINDOWS_CAPTURE_DEFAULT_CHANNELS = 1;

export type WindowsAudioCaptureFormat = "f32le" | "s16le";

export interface WindowsAudioCaptureOptions {
  rate?: number;
  channels?: number;
  format?: WindowsAudioCaptureFormat;
  /** Process tree PID to exclude via `PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE` (defaults to `process.pid`). */
  excludePid?: number;
  /** Specific process tree PID to capture via `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE`. */
  targetPid?: number;
}

export interface WindowsAudioCapturePlan {
  backend: "win-hands-native" | "powershell";
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  rate: number;
  channels: number;
  format: WindowsAudioCaptureFormat;
  excludePid?: number;
  targetPid?: number;
}

export function resolveWindowsAudioCapturePlan(
  source = "default",
  options: WindowsAudioCaptureOptions = {},
  deps: {
    scriptPath: string;
    nativeBinaryPath?: string | null;
    powershell: string | null;
    powershellProblem?: string;
    env?: NodeJS.ProcessEnv;
    checkExists?: (path: string) => boolean;
    selfPid?: number;
  },
): WindowsAudioCapturePlan {
  const checkExists = deps.checkExists ?? existsSync;
  const rate =
    typeof options.rate === "number" && Number.isFinite(options.rate)
      ? Math.max(WINDOWS_CAPTURE_MIN_RATE, Math.min(WINDOWS_CAPTURE_MAX_RATE, Math.round(options.rate)))
      : WINDOWS_CAPTURE_DEFAULT_RATE;
  const channels =
    typeof options.channels === "number" && Number.isFinite(options.channels)
      ? Math.max(
          WINDOWS_CAPTURE_MIN_CHANNELS,
          Math.min(WINDOWS_CAPTURE_MAX_CHANNELS, Math.round(options.channels)),
        )
      : WINDOWS_CAPTURE_DEFAULT_CHANNELS;
  const format: WindowsAudioCaptureFormat = options.format === "s16le" ? "s16le" : "f32le";

  const nativeBin =
    deps.nativeBinaryPath !== undefined
      ? deps.nativeBinaryPath
      : resolveNativeWinHandsBinary(deps.scriptPath, undefined, checkExists);

  if (nativeBin && checkExists(nativeBin)) {
    let targetPid: number | undefined;
    if (
      typeof options.targetPid === "number" &&
      Number.isInteger(options.targetPid) &&
      options.targetPid > 0
    ) {
      targetPid = options.targetPid;
    } else {
      const pidMatch = /^(?:pid:)?(\d+)$/i.exec(source.trim());
      if (pidMatch?.[1]) {
        const parsed = Number(pidMatch[1]);
        if (Number.isInteger(parsed) && parsed > 0) {
          targetPid = parsed;
        }
      }
    }

    const args = ["wasapi-capture"];
    let excludePid: number | undefined;
    if (targetPid !== undefined) {
      args.push("--target-pid", String(targetPid));
    } else {
      excludePid =
        typeof options.excludePid === "number" &&
        Number.isInteger(options.excludePid) &&
        options.excludePid > 0
          ? options.excludePid
          : (deps.selfPid ?? process.pid);
      args.push("--exclude-pid", String(excludePid));
    }
    args.push("--rate", String(rate), "--channels", String(channels), "--format", format);

    return {
      backend: "win-hands-native",
      command: nativeBin,
      args,
      rate,
      channels,
      format,
      ...(targetPid !== undefined ? { targetPid } : { excludePid }),
    };
  }

  if (!checkExists(deps.scriptPath)) {
    throw new Error(
      "Remembering what the PC played is not yet available in packaged Windows builds without win-hands.exe.",
    );
  }
  if (deps.powershell === null) {
    throw new Error(
      `Remembering what the PC played is unavailable. ${deps.powershellProblem ?? ""}`.trim(),
    );
  }
  return {
    backend: "powershell",
    command: deps.powershell,
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      deps.scriptPath,
      "wasapi-capture",
    ],
    env: { ...(deps.env ?? process.env), AI_CHAN_WASAPI_SOURCE: source },
    rate,
    channels,
    format,
  };
}

export class WindowsPlatformAdapter implements PlatformAdapter {
  readonly platform = "win32" as const;
  private readonly scriptPath: string;
  private readonly nativeBinaryPath: string | null;
  private readonly env: NodeJS.ProcessEnv;
  private readonly runScript: (verb: string, payload: unknown, withinMs?: number) => Promise<string>;
  private readonly spawnCaptureProcess?: (
    command: string,
    args: readonly string[],
    options: { stdio: ["ignore", "pipe", "ignore"]; windowsHide: true; env?: NodeJS.ProcessEnv },
  ) => ChildProcess;
  private readonly primaryWorker: PersistentWinWorker | null;
  private readonly fallbackWorker: PersistentWinWorker | null;
  private readonly workerKind: "native" | "powershell" | "custom";
  private readonly hasFallbackScript: boolean;
  private readonly antiCheatGuard: AntiCheatBoundaryGuard | null;
  private readonly substrate: NativeSubstrateSupervisor | null;
  private readonly ownsSubstrate: boolean;
  readonly nativeSubstrate?: NativeSubstrateProbe;
  /**
   * Windows' own PowerShell, by full path, that `win_hands.ps1` runs in; null, with the reason
   * in `powershellProblem`, when it cannot be named (see windowsPrograms.ts). Never a
   * "powershell.exe" looked up on PATH or in the current folder.
   */
  private readonly powershell: string | null;
  private readonly powershellProblem: string;

  constructor(options: {
    scriptPath: string;
    nativeBinaryPath?: string;
    requestTimeoutMs?: number;
    spawnProcess?: PersistentWinWorkerOptions["spawnProcess"];
    spawnCaptureProcess?: (
      command: string,
      args: readonly string[],
      options: { stdio: ["ignore", "pipe", "ignore"]; windowsHide: true; env?: NodeJS.ProcessEnv },
    ) => ChildProcess;
    runScript?: (verb: string, payload: unknown) => Promise<string>;
    antiCheatGuard?: AntiCheatBoundaryGuard;
    /** Where `SystemRoot` is read from, for Windows' own PowerShell; by default this process's. */
    env?: NodeJS.ProcessEnv;
    nativeSubstrate?: NativeSubstrateSupervisor | NativeSubstrateAdapterConfig;
  }) {
    this.scriptPath = options.scriptPath;
    this.env = options.env ?? process.env;
    this.spawnCaptureProcess = options.spawnCaptureProcess;
    this.antiCheatGuard = options.antiCheatGuard ?? null;
    this.hasFallbackScript = Boolean(options.spawnProcess) || existsSync(this.scriptPath);
    const nativeBin = resolveNativeWinHandsBinary(options.scriptPath, options.nativeBinaryPath);
    this.nativeBinaryPath = nativeBin;
    let powershell: string | null = null;
    let powershellProblem = "";
    try {
      powershell = windowsSystemProgram("powershell.exe", options.env ?? process.env);
    } catch (error) {
      powershellProblem = error instanceof Error ? error.message : String(error);
    }
    this.powershell = powershell;
    this.powershellProblem = powershellProblem;

    if (options.nativeSubstrate instanceof NativeSubstrateSupervisor) {
      this.substrate = options.nativeSubstrate;
      this.ownsSubstrate = false;
    } else if (options.nativeSubstrate?.enabled) {
      const bin =
        options.nativeSubstrate.binaryPath ??
        resolveNativeWinHandsBinary(options.scriptPath, options.nativeBinaryPath);
      this.substrate = new NativeSubstrateSupervisor({
        platform: "win32",
        binaryPath: bin,
        expectedSha256: options.nativeSubstrate.expectedSha256,
        verifySignature: options.nativeSubstrate.verifySignature,
        maxRestarts: options.nativeSubstrate.maxRestarts,
        requestTimeoutMs: options.nativeSubstrate.requestTimeoutMs ?? options.requestTimeoutMs,
        env: options.env ?? process.env,
      });
      this.ownsSubstrate = true;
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
              const streams = await this.audioLoopback.listStreams().catch(() => []);
              return {
                mediaPlaying: streams.length > 0,
                players: streams.map((st) => ({ player: st.app, status: "Playing" })),
                micActive: false,
                micActiveClients: [],
                source: "fallback-win-ps1",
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
                source: "fallback-win-ps1",
              };
            },
          );
          return res.value;
        },
        dispose: () => sup.dispose(),
      };
    }
    if (options.runScript) {
      this.primaryWorker = null;
      this.fallbackWorker = null;
      this.workerKind = "custom";
      this.runScript = options.runScript;
      return;
    }

    const hasFallbackScript = this.hasFallbackScript;
    if (nativeBin) {
      this.workerKind = "native";
      const nativeWorker = new PersistentWinWorker({
        command: nativeBin,
        args: ["--serve"],
        requestTimeoutMs: options.requestTimeoutMs,
        spawnProcess: options.spawnProcess,
      });
      this.primaryWorker = nativeWorker;
      this.fallbackWorker = null;
      this.runScript = (verb, payload, withinMs) => nativeWorker.call(verb, payload, withinMs);
    } else {
      const psArgs = [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        this.scriptPath,
        "-Serve",
      ];
      const psWorker =
        hasFallbackScript && powershell !== null
          ? new PersistentWinWorker({
              command: powershell,
              args: psArgs,
              requestTimeoutMs: options.requestTimeoutMs,
              spawnProcess: options.spawnProcess,
            })
          : null;
      this.workerKind = "powershell";
      this.primaryWorker = psWorker;
      this.fallbackWorker = null;
      this.runScript = (verb, payload, withinMs) => {
        if (!psWorker) {
          return Promise.reject(
            new Error(
              hasFallbackScript
                ? `Windows desktop automation is unavailable. ${powershellProblem}`
                : "Windows desktop automation requires win-hands.exe (hands/win_hands.ps1 is excluded from packaged builds).",
            ),
          );
        }
        return psWorker.call(verb, payload, withinMs);
      };
    }
  }

  activeWorkerKind(): "native" | "powershell" | "custom" {
    return this.workerKind;
  }

  async abilities(): Promise<HandsAbilities> {
    if (this.workerKind === "native") {
      return {
        controls: true,
        controlsProblem: "",
        input: true,
      };
    }
    const scriptRuns = this.hasFallbackScript && this.powershell !== null;
    if (this.workerKind === "custom" || scriptRuns) {
      return { controls: true, controlsProblem: "", input: true };
    }
    if (this.hasFallbackScript) {
      return { controls: false, controlsProblem: this.powershellProblem, input: false };
    }
    return {
      controls: false,
      controlsProblem: "The Windows desktop helper (win-hands.exe) is missing.",
      input: false,
    };
  }

  private assertHidAllowed(action: string, ...targets: (string | undefined)[]): void {
    assertAntiCheatBoundary(action, { guard: this.antiCheatGuard, targets });
  }

  getNativeSubstrate(): NativeSubstrateSupervisor | null {
    return this.substrate;
  }

  dispose(): void {
    this.primaryWorker?.dispose();
    this.fallbackWorker?.dispose();
    if (this.ownsSubstrate) {
      this.substrate?.dispose();
    }
  }

  readonly windowManager: PlatformAdapter["windowManager"] = {
    layout: async () => parseWin32WindowsJson(await this.runScript("layout", {})),
    windowAt: async (x: number, y: number) => {
      const raw = await this.runScript("window-at", { x: Math.round(x), y: Math.round(y) });
      const parsed = JSON.parse(raw) as Record<string, unknown> | null;
      return parsed && typeof parsed["id"] === "string"
        ? { id: parsed["id"], app: String(parsed["app"] ?? ""), title: String(parsed["title"] ?? "") }
        : null;
    },
    act: async (windowId: string, action: WindowAction) => {
      this.assertHidAllowed(`window:${action}`, windowId);
      const raw = await this.runScript("act", { id: windowId, action });
      return raw.trim() === "true";
    },
    lockScreen: async () => {
      await this.runScript("lock", {});
    },
  };

  readonly accessibilityTree: PlatformAdapter["accessibilityTree"] = {
    controls: async (target, words = "", withinMs) => {
      if (
        this.antiCheatGuard?.isVirtualHidLocked() ||
        findProtectedGameTarget(target.app, target.title)
      ) {
        this.assertHidAllowed("controls", target.app, target.title);
      }
      const raw = await this.runScript("controls", { ...target, words }, withinMs);
      const controls = parseUiaControlsJson(raw);
      return { window: target.title, controls, more: 0, text: [] };
    },
    press: async (target, control) => {
      this.assertHidAllowed("press", target.app, target.title);
      const raw = await this.runScript("press", { ...target, ...control });
      const ans = JSON.parse(raw) as Record<string, unknown>;
      return {
        kind: typeof ans["kind"] === "string" ? ans["kind"] : "control",
        name: typeof ans["name"] === "string" ? ans["name"] : "",
        ...(typeof ans["on"] === "boolean" ? { on: ans["on"] } : {}),
      };
    },
    fill: async (target, control, text) => {
      this.assertHidAllowed("fill", target.app, target.title);
      const raw = await this.runScript("fill", { ...target, ...control, text });
      const ans = JSON.parse(raw) as Record<string, unknown>;
      return {
        field: typeof ans["field"] === "string" ? ans["field"] : "",
        now: typeof ans["now"] === "string" ? ans["now"] : "",
      };
    },
  };

  readonly inputInjector: PlatformAdapter["inputInjector"] = {
    pointer: async (x, y, click) => {
      this.assertHidAllowed("pointer");
      await this.runScript("pointer", { x, y, ...(click ?? {}) });
    },
    keys: async (combo, times = 1) => {
      this.assertHidAllowed("keys");
      await this.runScript("keys", { keys: combo, times });
    },
    type: async (text) => {
      this.assertHidAllowed("type");
      await this.runScript("type", { text });
    },
    scroll: async (notches) => {
      this.assertHidAllowed("scroll");
      await this.runScript("scroll", { notches });
    },
  };

  readonly screenCapture: PlatformAdapter["screenCapture"] = {
    captureScreen: async (outPath) => {
      await this.runScript("capture", { outPath });
    },
    captureWindow: async (window, outPath) => {
      await this.runScript("capture", { windowId: window.id, outPath });
    },
  };

  readonly clipboard: NonNullable<PlatformAdapter["clipboard"]> = {
    read: () => this.runScript("clipboard-read", {}),
    write: async (text: string) => {
      if (this.antiCheatGuard?.isVirtualHidLocked()) {
        this.assertHidAllowed("clipboard:write");
      }
      await this.runScript("clipboard-write", { text });
    },
  };

  readonly media: NonNullable<PlatformAdapter["media"]> = {
    nowPlaying: async () => [],
    control: async (action: MediaAction): Promise<NowPlaying | null> => {
      await this.runScript("media-control", { action });
      return null;
    },
    getVolume: async () => {
      const parsed = JSON.parse(await this.runScript("volume-get", {})) as {
        percent?: number;
        muted?: boolean;
      };
      return {
        percent: typeof parsed.percent === "number" ? parsed.percent : 50,
        muted: parsed.muted === true,
      };
    },
    setVolume: async (percent: number) => {
      const parsed = JSON.parse(
        await this.runScript("volume-set", {
          percent: Math.min(100, Math.max(0, Math.round(percent))),
        }),
      ) as { percent?: number; muted?: boolean };
      return {
        percent: typeof parsed.percent === "number" ? parsed.percent : Math.round(percent),
        muted: parsed.muted === true,
      };
    },
    setMuted: async (muted: boolean) => {
      const parsed = JSON.parse(await this.runScript("volume-mute", { muted })) as {
        percent?: number;
        muted?: boolean;
      };
      return {
        percent: typeof parsed.percent === "number" ? parsed.percent : 50,
        muted: parsed.muted === true,
      };
    },
  };

  readonly audioLoopback: PlatformAdapter["audioLoopback"] = {
    isAvailable: async () => (await this.runScript("wasapi-check", {})).trim() === "true",
    listStreams: async (): Promise<PlatformAudioStream[]> => {
      const raw = await this.runScript("wasapi-streams", {});
      const list = JSON.parse(raw) as unknown;
      if (!Array.isArray(list)) return [];
      return list
        .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
        .map((item) => ({
          id: String(item["id"] ?? ""),
          app: String(item["app"] ?? "unknown"),
          mediaName: String(item["mediaName"] ?? ""),
        }));
    },
    spawnCapture: (source = "default", options?: WindowsAudioCaptureOptions) => {
      const plan = resolveWindowsAudioCapturePlan(source, options, {
        scriptPath: this.scriptPath,
        nativeBinaryPath: this.nativeBinaryPath,
        powershell: this.powershell,
        powershellProblem: this.powershellProblem,
        env: this.env,
      });
      const spawnFn =
        this.spawnCaptureProcess ?? ((cmd, args, opts) => spawn(cmd, [...args], opts));
      return spawnFn(plan.command, plan.args, {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        ...(plan.env ? { env: plan.env } : {}),
      });
    },
  };

  readonly systemNotices: PlatformAdapter["systemNotices"] = {
    isAvailable: async () => existsSync(this.scriptPath),
    spawnMonitor: (): MonitorChild => {
      if (!existsSync(this.scriptPath)) {
        throw new Error(
          "Reading Windows desktop notifications is not yet available in packaged Windows builds.",
        );
      }
      if (this.powershell === null) {
        throw new Error(
          `Reading Windows desktop notifications is unavailable. ${this.powershellProblem}`,
        );
      }
      const child = spawn(
        this.powershell,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", this.scriptPath, "notices-monitor"],
        { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
      );
      const MAX_LINE_CHARS = 16_384;
      let heard: ((line: string) => void) | null = null;
      let pending = "";
      let skipping = false;
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        let rest = chunk;
        for (let at = rest.indexOf("\n"); at !== -1; at = rest.indexOf("\n")) {
          const line = pending + rest.slice(0, at);
          rest = rest.slice(at + 1);
          pending = "";
          if (skipping) skipping = false;
          else if (line.length <= MAX_LINE_CHARS) heard?.(line);
        }
        if (skipping) return;
        pending += rest;
        if (pending.length > MAX_LINE_CHARS) {
          pending = "";
          skipping = true;
        }
      });
      let ended = false;
      let listener: ((how: { missing: boolean }) => void) | null = null;
      let how: { missing: boolean } | null = null;
      const end = (missing: boolean): void => {
        if (ended) return;
        ended = true;
        heard = null;
        how = { missing };
        listener?.(how);
      };
      child.on("error", (error: NodeJS.ErrnoException) => end(error.code === "ENOENT"));
      child.on("exit", () => end(false));
      return {
        onLine: (listen) => {
          heard = listen;
        },
        onExit: (ended_) => {
          listener = ended_;
          if (how) ended_(how);
        },
        kill: () => {
          if (!ended) child.kill("SIGTERM");
        },
      };
    },
  };

  readonly gameDetector: PlatformAdapter["gameDetector"] = {
    activeFullscreenGame: async () => {
      const state = parseQunsState(await this.runScript("game-state", {}));
      return state.fullscreenGame ? (state.processName ?? state.state) : null;
    },
    gpuVramStatus: async () => {
      return parseWin32GpuVramJson(await this.runScript("gpu-vram", {}));
    },
  };
}
