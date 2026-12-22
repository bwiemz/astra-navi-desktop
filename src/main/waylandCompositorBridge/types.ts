import type { KwinPerchActiveWindow, KwinPerchEvent } from "../kwin.ts";
import type { InputRect } from "../linuxInputRegion.ts";

/**
 * Pure type definitions for the Multi-Compositor Wayland Perching Bridge Registry.
 * Zero runtime imports or exports.
 */

export type WaylandCompositorBackendKind =
  | "kwin-wayland"
  | "hyprland-ipc"
  | "sway-wlroots"
  | "gnome-extension"
  | "x11-ewmh";

export type WaylandDegradationMode =
  | "native-compositor"
  | "portal-only"
  | "x11-bounds"
  | "unsupported";

export type WaylandCompositorEvent = KwinPerchEvent;
export type WaylandActiveWindow = KwinPerchActiveWindow;

export interface WaylandCompositorPerchBridge {
  readonly running: boolean;
  readonly compositorKind: WaylandCompositorBackendKind;
  readonly degradationMode: WaylandDegradationMode;
  readonly usesVisualSetShape: false;
  start(): Promise<boolean>;
  sendMove(x: number, y: number): void;
  sendRestore(x: number, y: number): void;
  sendPoll?(): void;
  setCompanionLayer?(keepAbove: boolean, skipTaskbar: boolean): Promise<boolean>;
  stop(restoreTo?: { x: number; y: number } | null): Promise<void>;
}

export interface WaylandCompositorDetection {
  readonly kind: WaylandCompositorBackendKind | null;
  readonly isWayland: boolean;
  readonly desktop: string;
  readonly sessionType: string;
  readonly degradationMode: WaylandDegradationMode;
  readonly socketPath: string | null;
  readonly eventSocketPath: string | null;
}

export interface WaylandPerchBridgeCreateOptions {
  appId: string;
  title: string;
  ownPid?: number;
  ownApps?: readonly string[];
  scriptDir?: string;
  env?: NodeJS.ProcessEnv;
  hyprlandSocketPath?: string;
  hyprlandEventSocketPath?: string;
  swaySocketPath?: string;
  gnomePollIntervalMs?: number;
  onEvent(event: WaylandCompositorEvent): void;
}

export interface WaylandCompositorBridgeDescriptor {
  readonly kind: WaylandCompositorBackendKind;
  readonly displayName: string;
  readonly eventDriven: boolean;
  readonly supportsLayerShell: boolean;
  readonly usesVisualSetShape: false;
  createBridge(options: WaylandPerchBridgeCreateOptions): WaylandCompositorPerchBridge;
}

export interface HyprlandSocket2Event {
  readonly event: string;
  readonly data: string;
}

export interface HyprlandIpcPerchBridgeOptions {
  appId: string;
  title: string;
  ownPid?: number;
  ownApps?: readonly string[];
  env?: NodeJS.ProcessEnv;
  commandSocketPath?: string;
  eventSocketPath?: string;
  ipcTimeoutMs?: number;
  reconnectInitialMs?: number;
  reconnectMaxMs?: number;
  maxReconnectAttempts?: number;
  onEvent(event: WaylandCompositorEvent): void;
}

export interface I3IpcFrame {
  readonly type: number;
  readonly payload: string;
}

export type WlrLayerShellLayer = "background" | "bottom" | "top" | "overlay";
export type WlrLayerShellKeyboardInteractivity = "none" | "exclusive" | "on-demand";
export type WlrLayerShellAnchorEdge = "top" | "bottom" | "left" | "right";
export type WlrLayerShellRole =
  | "companion-perch"
  | "subtitles-bottom-center"
  | "coach-fullscreen-clickthrough";

export interface WlrLayerShellDescriptor {
  readonly protocol: "zwlr_layer_shell_v1";
  readonly role: WlrLayerShellRole;
  readonly namespace: string;
  readonly layer: WlrLayerShellLayer;
  readonly anchor: readonly WlrLayerShellAnchorEdge[];
  readonly exclusiveZone: number;
  readonly margin: {
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly left: number;
  };
  readonly keyboardInteractivity: WlrLayerShellKeyboardInteractivity;
  readonly clickThrough: boolean;
  readonly inputRegion: readonly InputRect[];
  readonly usesVisualSetShape: false;
}

export interface SwayWlrootsPerchBridgeOptions {
  appId: string;
  title: string;
  ownPid?: number;
  ownApps?: readonly string[];
  env?: NodeJS.ProcessEnv;
  socketPath?: string;
  ipcTimeoutMs?: number;
  reconnectInitialMs?: number;
  reconnectMaxMs?: number;
  maxReconnectAttempts?: number;
  onEvent(event: WaylandCompositorEvent): void;
}

export interface GnomeExtensionPerchBridgeOptions {
  appId: string;
  title: string;
  ownPid?: number;
  env?: NodeJS.ProcessEnv;
  /** Refresh interval (ms) while actively connected to the extension; `0` disables timer (poll-on-demand). */
  pollIntervalMs?: number;
  ipcTimeoutMs?: number;
  onEvent(event: WaylandCompositorEvent): void;
}
