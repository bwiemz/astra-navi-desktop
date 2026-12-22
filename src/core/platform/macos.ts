import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  assertAntiCheatBoundary,
  findProtectedGameTarget,
  type AntiCheatBoundaryGuard,
} from "../antiCheatGuard.ts";
import type { DesktopLayout, MediaAction, NowPlaying, WindowAction } from "../desktop.ts";
import type { Control, ControlList } from "../hands.ts";
import type { MonitorChild } from "../notices.ts";
import { resolveBundledRoot } from "../paths.ts";
import type { EarsProcess } from "../shipEars.ts";
import type { PlatformAdapter } from "./adapter.ts";
import {
  MACOS_CAPTURE_DEFAULT_CHANNELS,
  MACOS_CAPTURE_DEFAULT_RATE,
  MACOS_CAPTURE_MAX_CHANNELS,
  MACOS_CAPTURE_MAX_RATE,
  MACOS_CAPTURE_MIN_CHANNELS,
  MACOS_CAPTURE_MIN_RATE,
  clampMacOsCaptureChannels,
  clampMacOsCaptureRate,
  findExecutableOnMacOsPath,
  normalizeMacOsCaptureSource,
  parseCoreAudioDevices,
  resolveMacOsAudioCapturePlan,
} from "./macos/audioCapture.ts";
import {
  MACOS_ACT_CONTROL_JXA,
  MACOS_CLIPBOARD_WRITE_JXA,
  MACOS_CONTROLS_JXA,
  MACOS_KEYS_JXA,
  MACOS_POINTER_JXA,
  MACOS_TYPE_JXA,
  MACOS_WINDOW_ACT_JXA,
} from "./macos/jxaScripts.ts";
import {
  MACOS_KEY_CODES,
  isMacOsNativeRefusalError,
  isMacOsSecureTextField,
  normalizeMacOsWindowAction,
  normalizeNativeMacControlsList,
  parseMacOsAxControlRecords,
  parseMacOsAxControlsJson,
  parseMacOsSysctlMemory,
  parseMacOsWindowsJson,
  parseMacOsWindowsObject,
  resolveMacOsKeyStroke,
  scaleMacOsPointerCoords,
} from "./macos/parsers.ts";
import type {
  MacOsAdapterOptions,
  MacOsAudioCaptureBackend,
  MacOsAudioCaptureFormat,
  MacOsAudioCaptureOptions,
  MacOsAudioCapturePlan,
  MacOsAudioCaptureResolveDeps,
  MacOsAudioCaptureSource,
  MacOsAxControlRecord,
  MacOsCommandRunner,
  MacOsSpawnCommand,
  ResolvedMacOsKeyStroke,
} from "./macos/types.ts";
import {
  NativeSubstrateSupervisor,
  resolveNativeDarwinHandsBinary,
  type NativeCursorAndWindowResult,
  type NativeMediaStateResult,
  type NativeSubstrateProbe,
} from "./nativeSubstrate.ts";
import { matchControlExact } from "./safety.ts";

export {
  MACOS_CAPTURE_DEFAULT_CHANNELS,
  MACOS_CAPTURE_DEFAULT_RATE,
  MACOS_CAPTURE_MAX_CHANNELS,
  MACOS_CAPTURE_MAX_RATE,
  MACOS_CAPTURE_MIN_CHANNELS,
  MACOS_CAPTURE_MIN_RATE,
  MACOS_KEY_CODES,
  clampMacOsCaptureChannels,
  clampMacOsCaptureRate,
  findExecutableOnMacOsPath,
  isMacOsSecureTextField,
  normalizeMacOsCaptureSource,
  normalizeMacOsWindowAction,
  parseCoreAudioDevices,
  parseMacOsAxControlRecords,
  parseMacOsAxControlsJson,
  parseMacOsSysctlMemory,
  parseMacOsWindowsJson,
  parseMacOsWindowsObject,
  resolveMacOsAudioCapturePlan,
  resolveMacOsKeyStroke,
  scaleMacOsPointerCoords,
};
export type {
  MacOsAdapterOptions,
  MacOsAudioCaptureBackend,
  MacOsAudioCaptureFormat,
  MacOsAudioCaptureOptions,
  MacOsAudioCapturePlan,
  MacOsAudioCaptureResolveDeps,
  MacOsAudioCaptureSource,
  MacOsAxControlRecord,
  MacOsCommandRunner,
  MacOsSpawnCommand,
  ResolvedMacOsKeyStroke,
};

const execFileAsync = promisify(execFile);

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
