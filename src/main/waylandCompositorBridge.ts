import { KwinPerchBridge } from "./kwin.ts";
import {
  createLinuxInputRegionBackend,
  LinuxInputRegionController,
  type InputRect,
  type LinuxInputRegionDiagnostics,
  type LinuxInputRegionSources,
  type WaylandInputRegionBridge,
  type X11ShapeInputBridge,
} from "./linuxInputRegion.ts";
import { detectWaylandCompositor } from "./waylandCompositorBridge/common.ts";
import { GnomeExtensionPerchBridge } from "./waylandCompositorBridge/gnomeBridge.ts";
import { HyprlandIpcPerchBridge } from "./waylandCompositorBridge/hyprlandBridge.ts";
import { SwayWlrootsPerchBridge } from "./waylandCompositorBridge/swayBridge.ts";
import type {
  WaylandCompositorBackendKind,
  WaylandCompositorBridgeDescriptor,
  WaylandCompositorDetection,
  WaylandCompositorPerchBridge,
  WaylandPerchBridgeCreateOptions,
} from "./waylandCompositorBridge/types.ts";

/**
 * Multi-Compositor Wayland Perching Bridge Registry (`kwin-wayland`, `hyprland-ipc`,
 * `sway-wlroots`, `gnome-extension`, `x11-ewmh`) & Input-Only Click-Through Composition.
 *
 * Security & privacy invariants:
 * - Zero shell interpolation (`sh`, `hyprctl`, `swaymsg`, `dbus-send`, `gdbus` are NEVER spawned):
 *   Hyprland talks natively over Unix domain sockets (`.socket2.sock` + `.socket.sock`),
 *   Sway/wlroots speaks native binary `i3-ipc` framing over `$SWAYSOCK`, and GNOME talks over
 *   the persistent Unix-socket `SessionBus` (`openSessionBus()`).
 * - Strict address, container ID, and integer coordinate validation before transmitting any
 *   compositor move command.
 * - Applies the exact same canonical privacy filter as `KWIN_PRIVACY_FILTER` / `privacyDefaults.ts`
 *   (password managers, private/incognito browsers, sign-in/secret prompts, banking titles, and
 *   multi-pass percent decoding) so raw private titles never leave the bridge.
 * - Input-only click-through composes `LinuxInputRegionController` (`usesVisualSetShape: false`)
 *   and NEVER calls `BrowserWindow.setShape()`.
 * - Event-driven subscriptions (0% idle polling) on Hyprland & Sway with bounded reconnect backoff
 *   and clean resource teardown; graceful `"portal-only"` degradation on GNOME when the optional
 *   `app.astranavi.WindowBridge` Shell extension is absent.
 */

export type {
  GnomeExtensionPerchBridgeOptions,
  HyprlandIpcPerchBridgeOptions,
  HyprlandSocket2Event,
  I3IpcFrame,
  SwayWlrootsPerchBridgeOptions,
  WaylandActiveWindow,
  WaylandCompositorBackendKind,
  WaylandCompositorBridgeDescriptor,
  WaylandCompositorDetection,
  WaylandCompositorEvent,
  WaylandCompositorPerchBridge,
  WaylandDegradationMode,
  WaylandPerchBridgeCreateOptions,
  WlrLayerShellAnchorEdge,
  WlrLayerShellDescriptor,
  WlrLayerShellKeyboardInteractivity,
  WlrLayerShellLayer,
  WlrLayerShellRole,
} from "./waylandCompositorBridge/types.ts";

export {
  buildHyprlandMoveCommand,
  buildSwayLayerCommand,
  buildSwayMoveCommand,
  detectWaylandCompositor,
  isCompositorWindowPrivate,
  normalizeHyprlandAddress,
  normalizeSwayConId,
  redactCompositorWindowTitle,
  resolveHyprlandSocketPaths,
  validateBoundedCoordinate,
} from "./waylandCompositorBridge/common.ts";

export {
  HyprlandIpcPerchBridge,
  parseHyprlandMonitors,
  parseHyprlandSocket2Line,
} from "./waylandCompositorBridge/hyprlandBridge.ts";

export {
  buildWlrLayerShellDescriptor,
  decodeI3IpcFrames,
  encodeI3IpcMessage,
  I3_IPC_EVENT_TYPE,
  I3_IPC_HEADER_BYTES,
  I3_IPC_MAGIC,
  I3_IPC_MSG_TYPE,
  parseSwayOutputs,
  SwayWlrootsPerchBridge,
} from "./waylandCompositorBridge/swayBridge.ts";

export {
  GNOME_WINDOW_BRIDGE_INTERFACE,
  GNOME_WINDOW_BRIDGE_PATH,
  GNOME_WINDOW_BRIDGE_SERVICE,
  GnomeExtensionPerchBridge,
} from "./waylandCompositorBridge/gnomeBridge.ts";

// ---------- KWin Wrapper & X11 EWMH Descriptor Bridge ----------

class KwinRegistryPerchBridge implements WaylandCompositorPerchBridge {
  readonly compositorKind = "kwin-wayland" as const;
  readonly degradationMode = "native-compositor" as const;
  readonly usesVisualSetShape = false as const;
  private readonly inner: KwinPerchBridge;

  constructor(options: WaylandPerchBridgeCreateOptions) {
    if (!options.scriptDir) {
      throw new Error("KWin Wayland perch bridge requires scriptDir.");
    }
    this.inner = new KwinPerchBridge({
      appId: options.appId,
      title: options.title,
      ownPid: options.ownPid,
      scriptDir: options.scriptDir,
      env: options.env,
      onEvent: options.onEvent,
    });
  }

  get running(): boolean {
    return this.inner.running;
  }

  start(): Promise<boolean> {
    return this.inner.start();
  }

  sendMove(x: number, y: number): void {
    this.inner.sendMove(x, y);
  }

  sendRestore(x: number, y: number): void {
    this.inner.sendRestore(x, y);
  }

  sendPoll(): void {
    this.inner.sendPoll();
  }

  stop(restoreTo?: { x: number; y: number } | null): Promise<void> {
    return this.inner.stop(restoreTo);
  }
}

class X11EwmhStubPerchBridge implements WaylandCompositorPerchBridge {
  readonly compositorKind = "x11-ewmh" as const;
  readonly degradationMode = "x11-bounds" as const;
  readonly usesVisualSetShape = false as const;
  private started = false;

  get running(): boolean {
    return this.started;
  }

  async start(): Promise<boolean> {
    this.started = true;
    return true;
  }

  sendMove(): void {
    // X11 uses Electron BrowserWindow.setBounds directly via WindowPerchController.
  }

  sendRestore(): void {
    // X11 uses Electron BrowserWindow.setBounds directly via WindowPerchController.
  }

  async stop(): Promise<void> {
    this.started = false;
  }
}

// ---------- Input-Only Click-Through Composition ----------

/**
 * Coordinates compositor click-through strictly via `LinuxInputRegionController`
 * (`wl_surface.set_input_region` on Wayland / `XShapeCombineRectangles(..., ShapeInput)` on X11)
 * with `usesVisualSetShape: false` — never invoking `BrowserWindow.setShape()`.
 */
export class WaylandInputClickThroughCoordinator {
  readonly usesVisualSetShape = false as const;
  private readonly controller: LinuxInputRegionController;
  private readonly ownsController: boolean;

  constructor(options?: {
    controller?: LinuxInputRegionController | null;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    x11WindowId?: number | null;
    x11Bridge?: X11ShapeInputBridge | null;
    waylandBridge?: WaylandInputRegionBridge | null;
    throttleMs?: number;
    now?: () => number;
  }) {
    if (options?.controller) {
      this.controller = options.controller;
      this.ownsController = false;
    } else {
      this.controller = new LinuxInputRegionController({
        backend: createLinuxInputRegionBackend({
          env: options?.env,
          platform: options?.platform,
          x11WindowId: options?.x11WindowId,
          x11Bridge: options?.x11Bridge,
          waylandBridge: options?.waylandBridge,
        }),
        throttleMs: options?.throttleMs,
        now: options?.now,
      });
      this.ownsController = true;
    }
  }

  setDodgePassThrough(passThrough: boolean): void {
    this.controller.setFullPassThrough(passThrough);
  }

  updateSilhouette(sources: LinuxInputRegionSources): InputRect[] {
    return this.controller.updateFromSources(sources);
  }

  clear(): void {
    this.controller.clear();
  }

  flush(): void {
    this.controller.flush();
  }

  diagnostics(): LinuxInputRegionDiagnostics {
    return this.controller.diagnostics();
  }

  dispose(): void {
    if (this.ownsController) {
      this.controller.dispose();
    }
  }
}

// ---------- Extensible WaylandCompositorBridge Registry ----------

const BUILTIN_DESCRIPTORS: readonly WaylandCompositorBridgeDescriptor[] = [
  {
    kind: "kwin-wayland",
    displayName: "KWin Wayland",
    eventDriven: true,
    supportsLayerShell: false,
    usesVisualSetShape: false,
    createBridge: (options) => new KwinRegistryPerchBridge(options),
  },
  {
    kind: "hyprland-ipc",
    displayName: "Hyprland IPC",
    eventDriven: true,
    supportsLayerShell: true,
    usesVisualSetShape: false,
    createBridge: (options) =>
      new HyprlandIpcPerchBridge({
        appId: options.appId,
        title: options.title,
        ownPid: options.ownPid,
        ownApps: options.ownApps,
        env: options.env,
        commandSocketPath: options.hyprlandSocketPath,
        eventSocketPath: options.hyprlandEventSocketPath,
        onEvent: options.onEvent,
      }),
  },
  {
    kind: "sway-wlroots",
    displayName: "Sway/wlroots IPC",
    eventDriven: true,
    supportsLayerShell: true,
    usesVisualSetShape: false,
    createBridge: (options) =>
      new SwayWlrootsPerchBridge({
        appId: options.appId,
        title: options.title,
        ownPid: options.ownPid,
        ownApps: options.ownApps,
        env: options.env,
        socketPath: options.swaySocketPath,
        onEvent: options.onEvent,
      }),
  },
  {
    kind: "gnome-extension",
    displayName: "GNOME Shell Extension",
    eventDriven: false,
    supportsLayerShell: false,
    usesVisualSetShape: false,
    createBridge: (options) =>
      new GnomeExtensionPerchBridge({
        appId: options.appId,
        title: options.title,
        ownPid: options.ownPid,
        env: options.env,
        pollIntervalMs: options.gnomePollIntervalMs,
        onEvent: options.onEvent,
      }),
  },
  {
    kind: "x11-ewmh",
    displayName: "X11 EWMH",
    eventDriven: false,
    supportsLayerShell: false,
    usesVisualSetShape: false,
    createBridge: () => new X11EwmhStubPerchBridge(),
  },
];

export class WaylandCompositorBridgeRegistry {
  private readonly backends = new Map<WaylandCompositorBackendKind, WaylandCompositorBridgeDescriptor>();

  constructor(descriptors: readonly WaylandCompositorBridgeDescriptor[] = BUILTIN_DESCRIPTORS) {
    for (const descriptor of descriptors) {
      this.backends.set(descriptor.kind, descriptor);
    }
  }

  register(descriptor: WaylandCompositorBridgeDescriptor): void {
    this.backends.set(descriptor.kind, descriptor);
  }

  has(kind: WaylandCompositorBackendKind): boolean {
    return this.backends.has(kind);
  }

  get(kind: WaylandCompositorBackendKind): WaylandCompositorBridgeDescriptor | undefined {
    return this.backends.get(kind);
  }

  list(): WaylandCompositorBridgeDescriptor[] {
    return [...this.backends.values()];
  }

  detect(
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
  ): WaylandCompositorDetection {
    return detectWaylandCompositor(env, platform);
  }

  createForKind(
    kind: WaylandCompositorBackendKind,
    options: WaylandPerchBridgeCreateOptions,
  ): WaylandCompositorPerchBridge | null {
    const descriptor = this.backends.get(kind);
    if (!descriptor) return null;
    return descriptor.createBridge(options);
  }

  createForEnvironment(
    options: WaylandPerchBridgeCreateOptions,
    platform: NodeJS.Platform = process.platform,
  ): {
    detection: WaylandCompositorDetection;
    bridge: WaylandCompositorPerchBridge | null;
  } {
    const detection = this.detect(options.env ?? process.env, platform);
    if (!detection.kind) {
      return { detection, bridge: null };
    }
    const bridge = this.createForKind(detection.kind, options);
    return { detection, bridge };
  }
}

export const defaultWaylandCompositorBridgeRegistry = new WaylandCompositorBridgeRegistry();
