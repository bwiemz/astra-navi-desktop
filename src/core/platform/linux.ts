import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  clientOriginOf,
  clientRelativeOnWayland,
  controlsToScreen,
  findLayoutWindow,
  isWaylandSession,
  mayBeWindowRelative,
  positionsUntrustworthy,
  withoutPositions,
} from "../a11yScreenRects.ts";
import { unlessAbsent } from "../absentPrograms.ts";
import type { AccessibilitySwitch } from "../accessibilitySwitch.ts";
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
  afterStopped,
  rehearsing,
  runUntil,
  setMuted,
  setVolume,
  windowAt,
  writeClipboard,
  type DesktopLayout,
  type DesktopRunner,
  type WindowAction,
  type WindowDetail,
} from "../desktop.ts";
import {
  Hands,
  HandsRefusal,
  NoSuchControl,
  SeveralControls,
  type Control,
  type ControlList,
  type ControlRect,
  type HandsAbilities,
  readFrameOrigin,
  readToolkit,
  REST_AFTER_MS,
} from "../hands.ts";
import { startMonitor } from "../notices.ts";
import { resolveBundledRoot } from "../paths.ts";
import { SHIP_EARS_RATE } from "../shipEars.ts";
import type { PlatformAdapter, PlatformAudioStream, PlatformCompanionOverlay } from "./adapter.ts";
import {
  NativeSubstrateSupervisor,
  resolveNativeHelperBinary,
  type NativeCursorAndWindowResult,
  type NativeMediaStateResult,
  type NativeSubstrateAdapterConfig,
  type NativeSubstrateProbe,
} from "./nativeSubstrate.ts";
import { XdgDesktopPortalAdapter, type XdgPortalCapabilities } from "./xdgPortal.ts";

export type LinuxCommandRunner = (
  program: string,
  args: readonly string[],
  timeoutMs?: number,
) => Promise<{ stdout: string; stderr?: string }>;

const defaultRunner = (
  program: string,
  args: readonly string[],
  timeoutMs = 10_000,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr?: string }> => {
  if (signal?.aborted) return Promise.reject(new Error(`Not run: "${program}" was stopped.`));
  return new Promise((resolve, reject) => {
    const child = execFile(
      program,
      args,
      {
        timeout: timeoutMs,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        ...(signal ? { signal } : {}),
      },
      (error, stdout, stderr) => {
        if (!error) return resolve({ stdout, stderr });
        if (signal?.aborted) afterStopped(child, () => reject(error));
        else reject(error);
      },
    );
  });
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
  const right = Math.max(left + 1, Math.min(imgW, Math.round((window.x + window.width) * scaleX)));
  const bottom = Math.max(top + 1, Math.min(imgH, Math.round((window.y + window.height) * scaleY)));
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
  /** The one owner of the desktop's accessibility switch, for the Hands made here. */
  accessibilitySwitch?: AccessibilitySwitch;
  runner?: LinuxCommandRunner;
  env?: NodeJS.ProcessEnv;
  /** Delay after `ctrl+v` before restoring prior clipboard (default 120 ms). */
  pasteSettleMs?: number;
  sleep?: (ms: number) => Promise<void>;
  clipboardRead?: () => Promise<string>;
  clipboardWrite?: (text: string) => Promise<void>;
  getDesktopLayout?: () => Promise<DesktopLayout>;
  nativeSubstrate?: NativeSubstrateSupervisor | NativeSubstrateAdapterConfig;
  /** Optional explicit compiled `linux-hands` binary path for native-first AT-SPI2 controls (`null` disables auto-discovery). */
  nativeHandsBinaryPath?: string | null;
}

function parseNativeControlRect(raw: unknown): ControlRect | undefined {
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
    return { x, y, width, height };
  }
  return undefined;
}

function normalizeNativeLinuxControls(raw: unknown): Control[] {
  if (!Array.isArray(raw)) return [];
  const out: Control[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const c = item as Record<string, unknown>;
    if (
      typeof c["n"] !== "number" ||
      typeof c["kind"] !== "string" ||
      typeof c["name"] !== "string"
    ) {
      continue;
    }
    const rect = parseNativeControlRect(c["rect"]);
    out.push({
      n: c["n"],
      kind: c["kind"],
      name: c["name"],
      ...(typeof c["value"] === "string" ? { value: c["value"] } : {}),
      ...(typeof c["on"] === "boolean" ? { on: c["on"] } : {}),
      ...(typeof c["selected"] === "boolean" ? { selected: c["selected"] } : {}),
      ...(typeof c["greyed"] === "boolean" ? { greyed: c["greyed"] } : {}),
      ...(typeof c["focused"] === "boolean" ? { focused: c["focused"] } : {}),
      ...(typeof c["hidden"] === "boolean" ? { hidden: c["hidden"] } : {}),
      ...(rect ? { rect } : {}),
    });
  }
  return out;
}

const LINUX_NATIVE_SECURITY_REFUSAL_RE =
  /refused|password|protected|read-only|greyed out|multi-line|list its controls again/i;

function rethrowIfNativeLinuxRefusal(error: unknown): void {
  const msg = error instanceof Error ? error.message : String(error);
  if (msg === "NOMATCH") {
    throw new NoSuchControl("NOMATCH");
  }
  for (const [mark, exact] of [
    ["SEVERAL ", true],
    ["CLOSEST ", false],
  ] as const) {
    if (msg.startsWith(mark)) {
      try {
        const parsed: unknown = JSON.parse(msg.slice(mark.length));
        throw new SeveralControls(normalizeNativeLinuxControls(parsed), exact);
      } catch (err) {
        if (err instanceof SeveralControls) throw err;
        throw new HandsRefusal("Several controls match.");
      }
    }
  }
  if (LINUX_NATIVE_SECURITY_REFUSAL_RE.test(msg)) {
    throw new HandsRefusal(msg);
  }
}

export class LinuxPlatformAdapter implements PlatformAdapter {
  readonly platform = "linux" as const;
  private readonly scriptDir: string;
  private readonly hands: Hands;
  private readonly ownsHands: boolean;
  private readonly portal: XdgDesktopPortalAdapter;
  private readonly runner: LinuxCommandRunner;
  /**
   * Aborted by dispose(): a desktop command this adapter still waits on (a window list,
   * pw-dump) is ended then, and none is started after.
   */
  private readonly putAway = new AbortController();
  /** The commands this adapter started that have not yet ended, for dispose() to wait on. */
  private readonly running = new Set<Promise<void>>();
  /** desktop.ts's commands, ended with the rest at dispose(). */
  private readonly desktopRunner: DesktopRunner;
  private readonly env: NodeJS.ProcessEnv;
  private readonly antiCheatGuard: AntiCheatBoundaryGuard | null;
  private readonly accessibilitySwitch: AccessibilitySwitch | null;
  /** Our hold on the switch while controls go to the native helper. */
  private nativeHold: Promise<() => void> | null = null;
  /** After dispose() no hold is taken again. */
  private closed = false;
  private nativeRestTimer: NodeJS.Timeout | null = null;
  private readonly pasteSettleMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly clipboardReadFn: () => Promise<string>;
  private readonly clipboardWriteFn: (text: string) => Promise<void>;
  private readonly substrate: NativeSubstrateSupervisor | null;
  private readonly ownsSubstrate: boolean;
  private readonly a11ySubstrate: NativeSubstrateSupervisor | null;
  private readonly ownsA11ySubstrate: boolean;
  readonly nativeSubstrate?: NativeSubstrateProbe;
  readonly windowManager: PlatformAdapter["windowManager"];

  constructor(options: LinuxPlatformAdapterOptions) {
    this.scriptDir = options.scriptDir;
    this.env = options.env ?? process.env;
    this.runner =
      options.runner ??
      ((program, args, timeoutMs) =>
        this.track(defaultRunner(program, args, timeoutMs, this.putAway.signal)));
    const desktopCommand = runUntil(this.putAway.signal);
    this.desktopRunner = (program, args, timeoutMs, stdinText) =>
      this.track(desktopCommand(program, args, timeoutMs, stdinText));
    this.antiCheatGuard = options.antiCheatGuard ?? null;
    this.accessibilitySwitch = options.accessibilitySwitch ?? null;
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
        ...(options.accessibilitySwitch
          ? { accessibilitySwitch: options.accessibilitySwitch }
          : {}),
      });
      this.ownsHands = true;
    }

    this.windowManager = {
      layout: (): Promise<DesktopLayout> =>
        options.getDesktopLayout
          ? options.getDesktopLayout()
          : desktopLayout(this.scriptDir, { env: this.env, runner: this.desktopRunner }),
      windowAt: (x: number, y: number) =>
        windowAt(this.scriptDir, x, y, { env: this.env, runner: this.desktopRunner }),
      act: async (windowId: string, action: WindowAction) => {
        this.assertHidAllowed(`window:${action}`, windowId);
        return actOnWindow(this.scriptDir, windowId, action, {
          env: this.env,
          runner: this.desktopRunner,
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

    // Native-first AT-SPI2 bridge: reuse active native substrate when configured, or auto-discover
    // compiled `linux-hands` unless explicitly forced to Python or disabled.
    const forcePython = this.env["ASTRA_NAVI_FORCE_PYTHON_HANDS"] === "1";
    const nativeSubstrateDisabled =
      options.nativeSubstrate !== undefined &&
      !(options.nativeSubstrate instanceof NativeSubstrateSupervisor) &&
      options.nativeSubstrate.enabled === false;
    if (this.substrate) {
      this.a11ySubstrate = this.substrate;
      this.ownsA11ySubstrate = false;
    } else if (
      !forcePython &&
      options.nativeHandsBinaryPath !== null &&
      !nativeSubstrateDisabled &&
      (!options.hands || options.nativeHandsBinaryPath !== undefined)
    ) {
      const bin =
        options.nativeHandsBinaryPath ??
        resolveNativeHelperBinary("linux", resolveBundledRoot(process.cwd()));
      if (bin) {
        this.a11ySubstrate = new NativeSubstrateSupervisor({
          platform: "linux",
          binaryPath: bin,
          env: this.env,
        });
        this.ownsA11ySubstrate = true;
      } else {
        this.a11ySubstrate = null;
        this.ownsA11ySubstrate = false;
      }
    } else {
      this.a11ySubstrate = null;
      this.ownsA11ySubstrate = false;
    }

    if (this.substrate) {
      const sup = this.substrate;
      this.nativeSubstrate = {
        diagnostics: () => sup.diagnostics(),
        controlPlane: () => sup.controlPlane(),
        actionRing: () => sup.actionRing(),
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

  /** Reports whether `accessibilityTree` will try compiled native `linux-hands` AT-SPI2 first or Python `hands.py`. */
  activeA11yBackend(): "native" | "python" {
    if (
      this.a11ySubstrate &&
      this.a11ySubstrate.state() !== "degraded" &&
      this.a11ySubstrate.state() !== "disposed" &&
      this.a11ySubstrate.diagnostics().binaryPath !== null
    ) {
      return "native";
    }
    return "python";
  }

  /** Holds the switch for the native helper, once, until rest() or dispose(). A failed hold is let pass. */
  private async holdForNative(): Promise<void> {
    if (this.closed) return;
    this.armNativeRest();
    const owner = this.accessibilitySwitch;
    if (!owner) return;
    const pending = (this.nativeHold ??= owner.hold("adapter-native"));
    try {
      await pending;
    } catch {
      if (this.nativeHold === pending) this.nativeHold = null;
    }
  }

  /** The native helper rests, and the switch is let go, after the same idle time as the Python helper's. */
  private armNativeRest(): void {
    if (this.nativeRestTimer) clearTimeout(this.nativeRestTimer);
    this.nativeRestTimer = setTimeout(() => {
      this.nativeRestTimer = null;
      this.releaseNativeHold();
      const sup = this.usableNativeA11y();
      if (sup && sup.state() === "ready") void sup.call("rest", {}).catch(() => undefined);
    }, REST_AFTER_MS);
    this.nativeRestTimer.unref();
  }

  private releaseNativeHold(): void {
    if (this.nativeRestTimer) clearTimeout(this.nativeRestTimer);
    this.nativeRestTimer = null;
    const pending = this.nativeHold;
    this.nativeHold = null;
    void pending?.then((release) => release()).catch(() => undefined);
  }

  private usableNativeA11y(): NativeSubstrateSupervisor | null {
    const sup = this.a11ySubstrate;
    if (!sup) return null;
    const st = sup.state();
    if (st === "degraded" || st === "disposed") return null;
    if (!sup.diagnostics().binaryPath) return null;
    return sup;
  }

  /**
   * On Wayland, AT-SPI rects are relative to the window's client area. Offsets them
   * into screen space using the compositor's layout. Never throws: any failure
   * returns the list as it came.
   */
  private async toScreenSpace(
    list: ControlList,
    target: { pid: number; title: string },
  ): Promise<ControlList> {
    try {
      if (!isWaylandSession(this.env)) return list;
      // GTK 4 reports no usable positions here; a wrong aim is worse than none.
      if (positionsUntrustworthy(list, true)) return withoutPositions(list);
      if (!mayBeWindowRelative(list) || !clientRelativeOnWayland(list)) return list;
      const layout = await this.windowManager.layout();
      const w = findLayoutWindow(layout, { pid: target.pid, title: target.title || list.window });
      return controlsToScreen(list, w ? clientOriginOf(w) : null, true);
    } catch {
      return list;
    }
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
    const problem = base.controlsProblem ? `${base.controlsProblem} (${extra})` : (extra ?? "");
    return {
      controls: base.controls,
      controlsProblem: problem,
      input: base.input,
    };
  }

  async rest(): Promise<void> {
    this.releaseNativeHold();
    if (this.ownsHands) {
      await this.hands.rest();
    }
    const sup = this.usableNativeA11y();
    if (sup && sup.state() === "ready") {
      await sup.call("rest", {}).catch(() => undefined);
    }
  }

  /**
   * Puts her away: her hands' helper is told to go, and the desktop commands this adapter still
   * waits on are ended. Resolves once the helper has exited and those commands have ended, so a
   * caller that waits leaves nothing of hers running.
   */
  dispose(): Promise<void> {
    this.closed = true;
    this.releaseNativeHold();
    const handsGone = this.ownsHands ? this.hands.dispose() : undefined;
    this.putAway.abort();
    if (this.ownsA11ySubstrate) {
      this.a11ySubstrate?.dispose();
    }
    if (this.ownsSubstrate) {
      this.substrate?.dispose();
    }
    return Promise.allSettled([handsGone, ...this.running]).then(() => undefined);
  }

  /** Notes `command` among those still running until it ends, for dispose() to wait on. */
  private track<T>(command: Promise<T>): Promise<T> {
    const ended = command.then(
      () => undefined,
      () => undefined,
    );
    this.running.add(ended);
    void ended.then(() => this.running.delete(ended));
    return command;
  }

  readonly accessibilityTree: PlatformAdapter["accessibilityTree"] = {
    controls: async (target, words, withinMs): Promise<ControlList> => {
      if (
        this.antiCheatGuard?.isVirtualHidLocked() ||
        findProtectedGameTarget(target.app, target.title)
      ) {
        this.assertHidAllowed("controls", target.app, target.title);
      }
      const sup = this.usableNativeA11y();
      if (sup) {
        await this.holdForNative();
        try {
          const raw = await sup.call<Record<string, unknown>>("controls", {
            pid: target.pid,
            title: target.title,
            words: words ?? "",
            name: words ?? "",
          });
          if (raw && typeof raw === "object") {
            const frame = readFrameOrigin(raw["frame"]);
            const toolkit = readToolkit(raw["toolkit"]);
            return this.toScreenSpace(
              {
                window: typeof raw["window"] === "string" ? raw["window"] : target.title,
                controls: normalizeNativeLinuxControls(raw["controls"]),
                more: typeof raw["more"] === "number" ? raw["more"] : 0,
                text: Array.isArray(raw["text"])
                  ? raw["text"].filter((line): line is string => typeof line === "string")
                  : [],
                ...(frame ? { frame } : {}),
                ...(toolkit ? { toolkit } : {}),
              },
              target,
            );
          }
        } catch (err) {
          rethrowIfNativeLinuxRefusal(err);
          // Native helper unavailable / AT-SPI2 bus unreachable / BARE -> clean fallback to Python AT-SPI2.
        }
      }
      return this.toScreenSpace(await this.requireHands().controls(target, words, withinMs), target);
    },
    press: async (target, control) => {
      this.assertHidAllowed("press", target.app, target.title);
      const sup = this.usableNativeA11y();
      if (sup) {
        await this.holdForNative();
        try {
          const raw = await sup.call<Record<string, unknown>>("press", {
            pid: target.pid,
            title: target.title,
            ...(control.name !== undefined ? { name: control.name } : {}),
            ...(control.which !== undefined ? { which: control.which } : {}),
            rehearse: rehearsing(),
          });
          if (raw && typeof raw === "object") {
            return {
              kind: typeof raw["kind"] === "string" ? raw["kind"] : "control",
              name: typeof raw["name"] === "string" ? raw["name"] : (control.name ?? ""),
              ...(typeof raw["on"] === "boolean" ? { on: raw["on"] } : {}),
            };
          }
        } catch (err) {
          rethrowIfNativeLinuxRefusal(err);
        }
      }
      return this.requireHands().press(target, control);
    },
    fill: async (target, control, text) => {
      this.assertHidAllowed("fill", target.app, target.title);
      const sup = this.usableNativeA11y();
      if (sup) {
        await this.holdForNative();
        try {
          const raw = await sup.call<Record<string, unknown>>("fill", {
            pid: target.pid,
            title: target.title,
            ...(control.name !== undefined ? { name: control.name } : {}),
            ...(control.which !== undefined ? { which: control.which } : {}),
            text,
            rehearse: rehearsing(),
          });
          if (raw && typeof raw === "object") {
            return {
              field: typeof raw["field"] === "string" ? raw["field"] : (control.name ?? ""),
              now: typeof raw["now"] === "string" ? raw["now"] : text,
            };
          }
        } catch (err) {
          rethrowIfNativeLinuxRefusal(err);
        }
      }
      return this.requireHands().fill(target, control, text);
    },
    readSelection: async () => {
      const sup = this.usableNativeA11y();
      if (sup) {
        try {
          const raw = await sup.call<Record<string, unknown>>("read_selection", {});
          if (raw && typeof raw === "object") {
            if (typeof raw["text"] === "string" && typeof raw["toolkit"] === "string") {
              return {
                text: raw["text"],
                toolkit: raw["toolkit"] as "konsole" | "firefox" | "chrome" | "gtk" | "qt" | "other",
                app: typeof raw["app"] === "string" ? raw["app"] : "",
                pid: typeof raw["pid"] === "number" ? raw["pid"] : -1,
                start: typeof raw["start"] === "number" ? raw["start"] : 0,
                end: typeof raw["end"] === "number" ? raw["end"] : 0,
                cut: raw["cut"] === true,
              };
            }
            if (raw["none"] === "no-selection" || raw["none"] === "no-focus" || raw["none"] === "too-big") {
              return { none: raw["none"] };
            }
          }
        } catch (err) {
          rethrowIfNativeLinuxRefusal(err);
        }
      }
      return this.requireHands().readSelection();
    },
  };

  readonly inputInjector: PlatformAdapter["inputInjector"] = {
    pointer: async (x, y, click, screen) => {
      this.assertHidAllowed("pointer");
      return this.requireHands().pointer(x, y, click, undefined, screen);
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
          await tryCmd("ffmpeg", ["-y", "-f", "x11grab", "-i", display, "-frames:v", "1", outPath])
        ) {
          return;
        }
      }
    }

    throw new Error(`Linux screen capture failed; tried: ${attempted.join(", ") || "none"}.`);
  }

  /**
   * Strictly window-bounded Linux capture that NEVER invokes fullscreen capture (`-f`,
   * `-window root`, bare `grim`, or full-desktop portal frames). Used when observation is
   * restricted to a permitted application window so out-of-window pixels are never requested.
   */
  private async captureWindowRegionTo(window: WindowDetail, outPath: string): Promise<void> {
    const x = Math.round(window.x);
    const y = Math.round(window.y);
    const width = Math.round(window.width);
    const height = Math.round(window.height);
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0
    ) {
      throw new Error("Linux window-scoped capture refused: invalid window bounds.");
    }

    const isWayland =
      (this.env["XDG_SESSION_TYPE"] ?? "").toLowerCase() === "wayland" ||
      Boolean(this.env["WAYLAND_DISPLAY"]) ||
      Boolean(this.env["HYPRLAND_INSTANCE_SIGNATURE"]) ||
      Boolean(this.env["SWAYSOCK"]);
    const display = this.env["DISPLAY"] ?? "";
    const winId = window.id?.trim() ?? "";
    const isX11WindowId = /^0x[0-9a-fA-F]+$/i.test(winId);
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

    if (isWayland) {
      if (await tryCmd("grim", ["-g", `${x},${y} ${width}x${height}`, outPath])) return;
      if (await tryCmd("spectacle", ["-b", "-n", "-a", "-o", outPath])) return;
      if (display && isX11WindowId) {
        if (await tryCmd("import", ["-window", winId, outPath])) return;
      }
    } else {
      if (isX11WindowId) {
        if (await tryCmd("import", ["-window", winId, outPath])) return;
      }
      if (display) {
        if (
          await tryCmd("ffmpeg", [
            "-y",
            "-f",
            "x11grab",
            "-video_size",
            `${width}x${height}`,
            "-i",
            `${display}+${x},${y}`,
            "-frames:v",
            "1",
            outPath,
          ])
        ) {
          return;
        }
      }
      if (await tryCmd("spectacle", ["-b", "-n", "-a", "-o", outPath])) return;
    }

    throw new Error(
      `Linux window-scoped capture failed without whole-screen fallback; tried: ${attempted.join(", ") || "none"}.`,
    );
  }

  readonly screenCapture: PlatformAdapter["screenCapture"] = {
    captureScreen: async (outPath: string) => {
      await this.captureFullScreenTo(outPath);
    },
    captureWindowRegion: async (window: WindowDetail, outPath: string) => {
      await this.captureWindowRegionTo(window, outPath);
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
          {
            ...window,
            x: window.x - (layout?.originX ?? 0),
            y: window.y - (layout?.originY ?? 0),
          },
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
        const { stdout } = await unlessAbsent("pw-dump", () => this.runner("pw-dump", [], 5_000));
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
        ...(snap.utilizationPercent !== null
          ? { utilizationPercent: snap.utilizationPercent }
          : {}),
        source: snap.source,
      };
    },
  };
}
