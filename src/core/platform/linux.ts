import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { loadSharp } from "../lazySharp.ts";
import {
  assertAntiCheatBoundary,
  findProtectedGameTarget,
  type AntiCheatBoundaryGuard,
} from "../antiCheatGuard.ts";
import { gameOnCard, readLinuxGpuVram } from "../cardWatch.ts";
import {
  actOnWindow,
  controlMedia,
  desktopLayout,
  getVolume,
  lockScreen,
  nowPlaying,
  readClipboard,
  rehearsing,
  setMuted,
  setVolume,
  windowAt,
  writeClipboard,
  type DesktopLayout,
  type WindowAction,
  type WindowDetail,
} from "../desktop.ts";
import { Hands, type ControlList, type HandsAbilities } from "../hands.ts";
import { startMonitor } from "../notices.ts";
import { resolveBundledRoot } from "../paths.ts";
import { SHIP_EARS_RATE } from "../shipEars.ts";
import type {
  PlatformAdapter,
  PlatformAudioStream,
  PlatformCompanionOverlay,
} from "./adapter.ts";
import {
  NativeSubstrateSupervisor,
  resolveNativeHelperBinary,
  type NativeCursorAndWindowResult,
  type NativeMediaStateResult,
  type NativeSubstrateAdapterConfig,
  type NativeSubstrateProbe,
} from "./nativeSubstrate.ts";
import { XdgDesktopPortalAdapter, type XdgPortalCapabilities } from "./xdgPortal.ts";

const execFileAsync = promisify(execFile);

export type LinuxCommandRunner = (
  program: string,
  args: readonly string[],
  timeoutMs?: number,
) => Promise<{ stdout: string; stderr?: string }>;

const defaultRunner: LinuxCommandRunner = async (program, args, timeoutMs = 10_000) => {
  const res = await execFileAsync(program, args, {
    timeout: timeoutMs,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: res.stdout, stderr: res.stderr };
};

/** Parses `pw-dump` JSON output for active application audio streams. */
export function parsePipeWireStreams(pwDumpJson: string): PlatformAudioStream[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(pwDumpJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const streams: PlatformAudioStream[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    const info = obj["info"] as Record<string, unknown> | undefined;
    const props = info?.["props"] as Record<string, unknown> | undefined;
    if (!props) continue;
    if (props["media.class"] !== "Stream/Output/Audio") continue;
    streams.push({
      id: String(obj["id"] ?? ""),
      app: String(props["application.name"] ?? props["node.name"] ?? "unknown"),
      mediaName: String(props["media.name"] ?? ""),
    });
  }
  return streams;
}

/**
 * Settle delay (ms) after sending `Ctrl+V` before restoring the user's prior clipboard,
 * preventing X11 SelectionRequest / Wayland wl_data_offer races from pasting the old clipboard.
 */
export const DEFAULT_LINUX_PASTE_SETTLE_MS = 120;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Scales a logical window rectangle into physical screenshot pixel bounds when
 * the captured image dimensions differ from the logical desktop layout (HiDPI / fractional scaling).
 */
export function scaleLinuxWindowCrop(
  window: Pick<WindowDetail, "x" | "y" | "width" | "height">,
  imageSize: { width: number; height: number },
  desktopSize?: { width: number; height: number } | null,
): { left: number; top: number; width: number; height: number; scaleX: number; scaleY: number } {
  const imgW = Math.max(1, Math.round(imageSize.width));
  const imgH = Math.max(1, Math.round(imageSize.height));
  const scaleX =
    desktopSize && Number.isFinite(desktopSize.width) && desktopSize.width > 0
      ? imgW / desktopSize.width
      : 1;
  const scaleY =
    desktopSize && Number.isFinite(desktopSize.height) && desktopSize.height > 0
      ? imgH / desktopSize.height
      : 1;
  const left = Math.max(0, Math.min(imgW - 1, Math.round(window.x * scaleX)));
  const top = Math.max(0, Math.min(imgH - 1, Math.round(window.y * scaleY)));
  const right = Math.max(
    left + 1,
    Math.min(imgW, Math.round((window.x + window.width) * scaleX)),
  );
  const bottom = Math.max(
    top + 1,
    Math.min(imgH, Math.round((window.y + window.height) * scaleY)),
  );
  return {
    left,
    top,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
    scaleX,
    scaleY,
  };
}

export interface LinuxPlatformAdapterOptions {
  scriptDir: string;
  hands?: Hands;
  handsScript?: string;
  portal?: XdgDesktopPortalAdapter;
  companionOverlay?: PlatformCompanionOverlay;
  antiCheatGuard?: AntiCheatBoundaryGuard;
  runner?: LinuxCommandRunner;
  env?: NodeJS.ProcessEnv;
  /** Delay after `ctrl+v` before restoring prior clipboard (default 120 ms). */
  pasteSettleMs?: number;
  sleep?: (ms: number) => Promise<void>;
  clipboardRead?: () => Promise<string>;
  clipboardWrite?: (text: string) => Promise<void>;
  getDesktopLayout?: () => Promise<DesktopLayout>;
  nativeSubstrate?: NativeSubstrateSupervisor | NativeSubstrateAdapterConfig;
}

export class LinuxPlatformAdapter implements PlatformAdapter {
  readonly platform = "linux" as const;
  private readonly scriptDir: string;
  private readonly hands: Hands;
  private readonly ownsHands: boolean;
  private readonly portal: XdgDesktopPortalAdapter;
  private readonly runner: LinuxCommandRunner;
  private readonly env: NodeJS.ProcessEnv;
  private readonly antiCheatGuard: AntiCheatBoundaryGuard | null;
  private readonly pasteSettleMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly clipboardReadFn: () => Promise<string>;
  private readonly clipboardWriteFn: (text: string) => Promise<void>;
  private readonly substrate: NativeSubstrateSupervisor | null;
  private readonly ownsSubstrate: boolean;
  readonly nativeSubstrate?: NativeSubstrateProbe;
  readonly windowManager: PlatformAdapter["windowManager"];

  constructor(options: LinuxPlatformAdapterOptions) {
    this.scriptDir = options.scriptDir;
    this.env = options.env ?? process.env;
    this.runner = options.runner ?? defaultRunner;
    this.antiCheatGuard = options.antiCheatGuard ?? null;
    this.pasteSettleMs = Math.max(
      0,
      Math.min(2_000, options.pasteSettleMs ?? DEFAULT_LINUX_PASTE_SETTLE_MS),
    );
    this.sleep = options.sleep ?? defaultSleep;
    this.clipboardReadFn = options.clipboardRead ?? (() => readClipboard());
    this.clipboardWriteFn =
      options.clipboardWrite ??
      ((text: string) =>
        writeClipboard(text, undefined, {
          ...(this.antiCheatGuard ? { antiCheatGuard: this.antiCheatGuard } : {}),
        }));
    this.portal = options.portal ?? new XdgDesktopPortalAdapter({ env: this.env });

    if (options.hands) {
      const wrappedAdapter = (options.hands as unknown as { options?: { adapter?: unknown } })
        ?.options?.adapter;
      if (wrappedAdapter) {
        throw new Error("Circular Hands/LinuxPlatformAdapter reference is not allowed.");
      }
      if (this.antiCheatGuard && !options.hands.hasAntiCheatGuard()) {
        options.hands.setAntiCheatGuard(this.antiCheatGuard);
      }
      this.hands = options.hands;
      this.ownsHands = false;
    } else {
      const scriptPath =
        options.handsScript ?? join(resolveBundledRoot(process.cwd()), "hands", "hands.py");
      this.hands = new Hands({
        script: scriptPath,
        ...(this.antiCheatGuard ? { antiCheatGuard: this.antiCheatGuard } : {}),
      });
      this.ownsHands = true;
    }

    this.windowManager = {
      layout: (): Promise<DesktopLayout> =>
        options.getDesktopLayout
          ? options.getDesktopLayout()
          : desktopLayout(this.scriptDir, { env: this.env }),
      windowAt: (x: number, y: number) => windowAt(this.scriptDir, x, y, { env: this.env }),
      act: async (windowId: string, action: WindowAction) => {
        this.assertHidAllowed(`window:${action}`, windowId);
        return actOnWindow(this.scriptDir, windowId, action, {
          env: this.env,
          ...(this.antiCheatGuard ? { antiCheatGuard: this.antiCheatGuard } : {}),
        });
      },
      lockScreen: () => lockScreen(),
      ...(options.companionOverlay ? { companionOverlay: options.companionOverlay } : {}),
    };

    if (options.nativeSubstrate instanceof NativeSubstrateSupervisor) {
      this.substrate = options.nativeSubstrate;
      this.ownsSubstrate = false;
    } else if (options.nativeSubstrate?.enabled) {
      const bin =
        options.nativeSubstrate.binaryPath ??
        resolveNativeHelperBinary("linux", resolveBundledRoot(process.cwd()));
      this.substrate = new NativeSubstrateSupervisor({
        platform: "linux",
        binaryPath: bin,
        expectedSha256: options.nativeSubstrate.expectedSha256,
        verifySignature: options.nativeSubstrate.verifySignature,
        maxRestarts: options.nativeSubstrate.maxRestarts,
        requestTimeoutMs: options.nativeSubstrate.requestTimeoutMs,
        env: this.env,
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
        queryMediaState: async () => {
          const res = await sup.withFallback<NativeMediaStateResult>(
            (s) => s.queryMediaState(),
            async () => {
              const streams = await this.audioLoopback.listStreams().catch(() => []);
              const micClients = streams
                .filter((st) => st.capturing === true)
                .map((st) => ({ app: st.app, streamName: st.mediaName }));
              return {
                mediaPlaying: streams.some((st) => !st.capturing),
                players: [],
                micActive: micClients.length > 0,
                micActiveClients: micClients,
                source: "fallback-pipewire",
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
                source: "fallback-layout",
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

  private assertHidAllowed(action: string, ...targets: (string | undefined)[]): void {
    assertAntiCheatBoundary(action, { guard: this.antiCheatGuard, targets });
  }

  private requireHands(): Hands {
    return this.hands;
  }

  async portalCapabilities(): Promise<XdgPortalCapabilities> {
    return this.portal.probe();
  }

  async abilities(): Promise<HandsAbilities> {
    const [base, caps] = await Promise.all([
      this.requireHands().abilities(),
      this.portal.probe().catch(() => null),
    ]);
    if (base.controls || !caps || caps.notices.length === 0) {
      return base;
    }
    const extra = caps.notices[0];
    const problem = base.controlsProblem
      ? `${base.controlsProblem} (${extra})`
      : (extra ?? "");
    return {
      controls: base.controls,
      controlsProblem: problem,
      input: base.input,
    };
  }

  async rest(): Promise<void> {
    if (this.ownsHands) {
      await this.hands.rest();
    }
  }

  dispose(): void {
    if (this.ownsHands) {
      void this.hands.dispose().catch(() => undefined);
    }
    if (this.ownsSubstrate) {
      this.substrate?.dispose();
    }
  }

  readonly accessibilityTree: PlatformAdapter["accessibilityTree"] = {
    controls: async (target, words): Promise<ControlList> => {
      if (
        this.antiCheatGuard?.isVirtualHidLocked() ||
        findProtectedGameTarget(target.app, target.title)
      ) {
        this.assertHidAllowed("controls", target.app, target.title);
      }
      return this.requireHands().controls(target, words);
    },
    press: async (target, control) => {
      this.assertHidAllowed("press", target.app, target.title);
      return this.requireHands().press(target, control);
    },
    fill: async (target, control, text) => {
      this.assertHidAllowed("fill", target.app, target.title);
      return this.requireHands().fill(target, control, text);
    },
  };

  readonly inputInjector: PlatformAdapter["inputInjector"] = {
    pointer: async (x, y, click) => {
      this.assertHidAllowed("pointer");
      return this.requireHands().pointer(x, y, click);
    },
    keys: async (combo, times) => {
      this.assertHidAllowed("keys");
      return this.requireHands().keys(combo, times);
    },
    scroll: async (notches) => {
      this.assertHidAllowed("scroll");
      return this.requireHands().scroll(notches);
    },
    type: async (text: string) => {
      this.assertHidAllowed("type");
      const hands = this.requireHands();
      const before = await this.clipboardReadFn().catch(() => null);
      await this.clipboardWriteFn(text);
      let pasted = false;
      try {
        if (!rehearsing()) {
          await hands.keys(["ctrl", "v"], 1);
          pasted = true;
        }
      } finally {
        if (before !== null) {
          if (pasted && this.pasteSettleMs > 0) {
            await this.sleep(this.pasteSettleMs);
          }
          await this.clipboardWriteFn(before).catch(() => undefined);
        }
      }
    },
  };

  readonly clipboard: NonNullable<PlatformAdapter["clipboard"]> = {
    read: () => readClipboard(),
    write: async (text: string) => {
      if (this.antiCheatGuard?.isVirtualHidLocked()) {
        this.assertHidAllowed("clipboard:write");
      }
      return writeClipboard(text, undefined, {
        ...(this.antiCheatGuard ? { antiCheatGuard: this.antiCheatGuard } : {}),
      });
    },
  };

  readonly media: NonNullable<PlatformAdapter["media"]> = {
    nowPlaying: () => nowPlaying(),
    control: (action) => controlMedia(action),
    getVolume: () => getVolume(),
    setVolume: (percent: number) => setVolume(percent),
    setMuted: (muted: boolean) => setMuted(muted),
  };

  private async captureFullScreenTo(outPath: string): Promise<void> {
    const isWayland =
      (this.env["XDG_SESSION_TYPE"] ?? "").toLowerCase() === "wayland" ||
      Boolean(this.env["WAYLAND_DISPLAY"]) ||
      Boolean(this.env["HYPRLAND_INSTANCE_SIGNATURE"]) ||
      Boolean(this.env["SWAYSOCK"]);
    const display = this.env["DISPLAY"] ?? "";
    const attempted: string[] = [];

    const tryCmd = async (program: string, args: readonly string[]): Promise<boolean> => {
      attempted.push(program);
      try {
        await this.runner(program, args, 10_000);
        return true;
      } catch {
        return false;
      }
    };

    if (await tryCmd("spectacle", ["-b", "-n", "-f", "-o", outPath])) return;

    if (isWayland) {
      if (await tryCmd("grim", [outPath])) return;
      if (await tryCmd("gnome-screenshot", ["-f", outPath])) return;
      attempted.push("xdg-portal-screencast");
      const portalRes = await this.portal.captureScreenFrame(outPath).catch(() => null);
      if (portalRes?.ok) return;
      if (display) {
        if (await tryCmd("import", ["-window", "root", outPath])) return;
      }
    } else {
      if (await tryCmd("import", ["-window", "root", outPath])) return;
      if (await tryCmd("scrot", [outPath])) return;
      if (display) {
        if (
          await tryCmd("ffmpeg", [
            "-y",
            "-f",
            "x11grab",
            "-i",
            display,
            "-frames:v",
            "1",
            outPath,
          ])
        ) {
          return;
        }
      }
    }

    throw new Error(
      `Linux screen capture failed; tried: ${attempted.join(", ") || "none"}.`,
    );
  }

  readonly screenCapture: PlatformAdapter["screenCapture"] = {
    captureScreen: async (outPath: string) => {
      await this.captureFullScreenTo(outPath);
    },
    captureWindow: async (window: WindowDetail, outPath: string) => {
      const fullTmp = `${outPath}.${randomBytes(6).toString("hex")}.full.png`;
      try {
        await this.captureFullScreenTo(fullTmp);
        const sharp = await loadSharp();
        const meta = await sharp(fullTmp).metadata();
        const imgW = meta.width ?? 0;
        const imgH = meta.height ?? 0;
        if (imgW <= 0 || imgH <= 0) throw new Error("Screen capture returned an empty image.");
        const layout = await this.windowManager.layout().catch(() => null);
        const desktopSize =
          layout && layout.width > 0 && layout.height > 0
            ? { width: layout.width, height: layout.height }
            : null;
        const { left, top, width, height } = scaleLinuxWindowCrop(
          window,
          { width: imgW, height: imgH },
          desktopSize,
        );
        await sharp(fullTmp).extract({ left, top, width, height }).png().toFile(outPath);
      } finally {
        await rm(fullTmp, { force: true }).catch(() => undefined);
      }
    },
  };

  readonly audioLoopback: PlatformAdapter["audioLoopback"] = {
    isAvailable: async () => {
      try {
        await this.runner("wpctl", ["--version"], 3_000);
        return true;
      } catch {
        return false;
      }
    },
    listStreams: async () => {
      try {
        const { stdout } = await this.runner("pw-dump", [], 5_000);
        return parsePipeWireStreams(stdout);
      } catch {
        return [];
      }
    },
    spawnCapture: (source = "@DEFAULT_MONITOR@") =>
      spawn(
        "parec",
        [
          `--device=${source}`,
          "--format=float32le",
          `--rate=${SHIP_EARS_RATE}`,
          "--channels=1",
          "--latency-msec=250",
          "--client-name=AI-chan",
          "--stream-name=what the PC is playing",
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      ),
  };

  readonly systemNotices: PlatformAdapter["systemNotices"] = {
    isAvailable: async () => {
      try {
        await this.runner("busctl", ["--user", "status"], 3_000);
        return true;
      } catch {
        return false;
      }
    },
    spawnMonitor: () => startMonitor(),
  };

  readonly gameDetector: PlatformAdapter["gameDetector"] = {
    activeFullscreenGame: () => gameOnCard(),
    gpuVramStatus: async () => {
      const snap = await readLinuxGpuVram();
      if (!snap || snap.totalVramBytes <= 0) return null;
      return {
        totalBytes: snap.totalVramBytes,
        freeBytes: snap.freeVramBytes,
        ...(snap.utilizationPercent !== null ? { utilizationPercent: snap.utilizationPercent } : {}),
        source: snap.source,
      };
    },
  };
}
