import type { DBUS_VARIANT_TAG } from "./constants.ts";

export type WaylandCompositor =
  | "gnome"
  | "hyprland"
  | "sway"
  | "kde"
  | "wlroots-other"
  | "unknown";

export type PortalInterfaceName =
  | "ScreenCast"
  | "GlobalShortcuts"
  | "RemoteDesktop"
  | "InputCapture"
  | "Background";

export interface PortalInterfaceCapability {
  name: PortalInterfaceName;
  dbusInterface: string;
  available: boolean;
  version: number | null;
  sourceTypes?: number | null;
  cursorModes?: number | null;
  deviceTypes?: number | null;
  supportsPersistMode?: boolean;
  supportsConnectToEis?: boolean;
  supportedCapabilities?: number | null;
  reason: string | null;
  fallbackHint: string | null;
}

export interface XdgPortalCapabilities {
  portalDaemonAvailable: boolean;
  compositor: WaylandCompositor;
  desktop: string;
  sessionType: string;
  isWayland: boolean;
  isFlatpak: boolean;
  detectedBackends: string[];
  screenCast: PortalInterfaceCapability;
  globalShortcuts: PortalInterfaceCapability;
  remoteDesktop: PortalInterfaceCapability;
  inputCapture?: PortalInterfaceCapability;
  background?: PortalInterfaceCapability;
  notices: string[];
}

export interface WaylandPortalCapabilities extends XdgPortalCapabilities {
  desktopSessionId: string;
  tokenStorageKey: string;
  connectToEis: {
    available: boolean;
    methodDetected: boolean;
    remoteDesktopVersion: number | null;
    reason: string | null;
  };
  inputCapture: PortalInterfaceCapability;
}

export interface GlobalShortcutSpec {
  id: string;
  description: string;
  preferredTrigger?: string;
}

export type PortalOperationResult<T> =
  | {
      ok: true;
      portal: PortalInterfaceName;
      compositor: WaylandCompositor;
      data: T;
    }
  | {
      ok: false;
      unsupported: boolean;
      cancelled?: boolean;
      portal: PortalInterfaceName;
      compositor: WaylandCompositor;
      reason: string;
      fallbackHint: string | null;
    };

export type DbusCommandRunner = (
  program: string,
  args: readonly string[],
  timeoutMs?: number,
) => Promise<string>;

export interface DbusVariant {
  readonly [DBUS_VARIANT_TAG]: true;
  readonly signature: string;
  readonly value: DbusValue;
}

export interface DbusDict {
  readonly [key: string]: DbusValue;
}

export type DbusValue =
  | string
  | number
  | bigint
  | boolean
  | DbusVariant
  | DbusDict
  | readonly DbusValue[];

export interface PortalDbusMessage {
  type: number;
  flags: number;
  serial: number;
  path?: string;
  interface?: string;
  member?: string;
  errorName?: string;
  replySerial?: number;
  destination?: string;
  sender?: string;
  signature: string;
  body: DbusValue[];
}

export interface PortalOutgoingDbusMessage {
  type: number;
  flags?: number;
  serial: number;
  path?: string;
  interface?: string;
  member?: string;
  errorName?: string;
  replySerial?: number;
  destination?: string;
  signature?: string;
  body?: readonly DbusValue[];
}

export interface PortalSignalEvent {
  readonly sender?: string;
  readonly path: string;
  readonly interface: string;
  readonly member: string;
  readonly body: readonly DbusValue[];
}

export interface PortalRequestResponse {
  readonly requestPath: string;
  readonly responseCode: number;
  readonly results: DbusDict;
}

export interface PortalDbusClient {
  readonly uniqueName: string;
  readonly isOpen: boolean;
  call(
    destination: string,
    path: string,
    iface: string,
    member: string,
    signature?: string,
    body?: readonly DbusValue[],
    options?: { timeoutMs?: number },
  ): Promise<DbusValue[]>;
  addMatch(rule: string, timeoutMs?: number): Promise<void>;
  removeMatch(rule: string): Promise<void>;
  onSignal(listener: (signal: PortalSignalEvent) => void): () => void;
  callPortalRequest(options: {
    iface: string;
    member: string;
    signature: string;
    body: readonly DbusValue[];
    handleToken: string;
    timeoutMs?: number;
  }): Promise<PortalRequestResponse>;
  close(error?: Error): void;
}

export interface BackgroundRequestOptions {
  reason?: string;
  autostart?: boolean;
  background?: boolean;
  commandline?: readonly string[];
  dbusActivatable?: boolean;
  parentWindow?: string;
  timeoutMs?: number;
}

export interface BackgroundRequestResult {
  requestPath: string;
  background: boolean;
  autostart: boolean;
  responseCode: number;
}

export interface ScreenCastSessionResult {
  requestPath: string;
  sessionHandleToken: string;
  sessionHandle?: string;
  sourceTypes: number;
  cursorMode: number;
  persistMode: number;
  restoreToken?: string;
}

export interface ScreenCastStartResult {
  requestPath: string;
  sessionHandle: string;
  nodeIds: number[];
  restoreToken?: string;
}

export interface GlobalShortcutsBindResult {
  requestPath: string;
  sessionHandleToken: string;
  sessionHandle?: string;
  shortcutIds: string[];
  unsubscribeSignals?: () => void;
}

export interface RemoteDesktopSessionResult {
  requestPath: string;
  sessionHandleToken: string;
  sessionHandle?: string;
  deviceTypes: number;
  persistMode: number;
  restoreToken?: string;
}

export interface CombinedRemoteDesktopScreenCastResult {
  requestPath: string;
  sessionHandleToken: string;
  sessionHandle: string;
  deviceTypes: number;
  sourceTypes: number;
  cursorMode: number;
  persistMode: number;
  nodeIds: number[];
  restoreToken?: string;
  tokenStorageKey: string;
}

export interface ConnectToEisResult {
  sessionHandle: string;
  connected: boolean;
  fdOrToken: number | null;
}

export interface PortalAdapterOpsHost {
  readonly runner: DbusCommandRunner;
  readonly activeSessions: Set<string>;
  readonly restoreTokens: Map<"ScreenCast" | "RemoteDesktop", string>;
  readonly signalUnsubscribers: Set<() => void>;
  tokenStorageKey(): string;
  isPersistentBusConnected(): boolean;
  loadPersistedRestoreTokens(): Promise<void>;
  persistRestoreToken(portal: "ScreenCast" | "RemoteDesktop", token: string | null): Promise<void>;
  ensurePersistentBus(timeoutMs?: number): Promise<PortalDbusClient | null>;
  probe(force?: boolean): Promise<XdgPortalCapabilities>;
  createScreenCastSession(options?: {
    sourceTypes?: number;
    cursorMode?: number;
    persistMode?: 0 | 1 | 2;
    sessionToken?: string;
    restoreToken?: string;
    selectSources?: boolean;
    parentWindow?: string;
    timeoutMs?: number;
  }): Promise<PortalOperationResult<ScreenCastSessionResult>>;
  startScreenCastSession(
    sessionHandle: string,
    options?: { parentWindow?: string; timeoutMs?: number },
  ): Promise<PortalOperationResult<ScreenCastStartResult>>;
  closeSession(sessionHandle: string): Promise<void>;
}
