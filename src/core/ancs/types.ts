import type { spawn } from "node:child_process";
import type {
  CompanionSenses,
  NotificationCategory,
  NotificationIntakeResult,
  NotificationPriority,
} from "../companionSenses.ts";

export type AncsEventIdValue = 0 | 1 | 2;

export type AncsCategoryIdValue = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11;

export type AncsNotificationAttributeIdValue = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface AncsNotificationSourceEvent {
  eventId: AncsEventIdValue;
  eventKind: "added" | "modified" | "removed";
  eventFlags: number;
  silent: boolean;
  important: boolean;
  preExisting: boolean;
  positiveAction: boolean;
  negativeAction: boolean;
  categoryId: number;
  categoryName: string;
  companionCategory: NotificationCategory;
  categoryCount: number;
  notificationUid: number;
}

export interface AncsAttributeSpec {
  id: AncsNotificationAttributeIdValue;
  /** Required by ANCS spec for Title (1), Subtitle (2), and Message (3). */
  maxLength?: number;
}

export interface AncsNotificationAttributes {
  notificationUid: number;
  appIdentifier: string;
  title: string;
  subtitle: string;
  message: string;
  messageSize?: number;
  dateRaw?: string;
  timestampIso?: string;
  positiveActionLabel?: string;
  negativeActionLabel?: string;
}

export interface AncsAppAttributes {
  appIdentifier: string;
  displayName: string;
}

/** Abstract GATT transport connecting `AncsClientSession` to BlueZ D-Bus or a local test harness. */
export interface AncsGattTransport {
  readonly deviceId: string;
  readonly deviceName: string;
  writeControlPoint(data: Buffer): Promise<void>;
  onNotificationSource(listener: (packet: Buffer) => void): () => void;
  onDataSource(listener: (chunk: Buffer) => void): () => void;
  close?(): Promise<void> | void;
}

export interface AncsSessionOptions {
  senses: CompanionSenses;
  transport: AncsGattTransport;
  attributes?: readonly AncsAttributeSpec[];
  /** Include historical `PreExisting` iOS notifications on connect (default false). */
  includePreExisting?: boolean;
  /** Per-request timeout awaiting Data Source response (default 4000 ms). */
  requestTimeoutMs?: number;
  /** Start session fail-closed paused (e.g. handsOff or vault locked). */
  paused?: boolean;
  /** Optional human-readable reason while paused ("hands-off" | "locked"). */
  pauseReason?: string | null;
  onNotificationIngested?: (
    event: AncsNotificationSourceEvent,
    attrs: AncsNotificationAttributes,
    result: NotificationIntakeResult,
  ) => void;
  onNotificationRemoved?: (uid: number) => void;
  onError?: (error: Error) => void;
}

export interface BluezAvailability {
  available: boolean;
  adapterPath: string | null;
  adapterPresentInSysfs: boolean;
  dbusReachable: boolean;
  reason: string;
}

export interface BluezAncsCharacteristics {
  devicePath: string;
  deviceName: string;
  notificationSourcePath: string;
  controlPointPath: string;
  dataSourcePath: string;
}

export type BluezCommandRunner = (
  program: string,
  args: readonly string[],
  timeoutMs?: number,
) => Promise<{ stdout: string; stderr: string }>;

export type DbusBusKind = "system" | "session";

export type ManagedObjectsTree = Record<string, Record<string, Record<string, unknown>>>;

export interface PersistentDbusGattClientOptions {
  /** D-Bus bus kind: `"system"` (default in production) or `"session"` (private dbus-daemon E2E). */
  bus?: DbusBusKind;
  /** Optional explicit D-Bus address (e.g. `unix:path=...` from a private test `dbus-daemon`). */
  busAddress?: string;
  /** Target D-Bus service owning ObjectManager + GattCharacteristic1 (default `"org.bluez"`). */
  serviceName?: string;
  /** BlueZ adapter name (default `"hci0"`). */
  adapterName?: string;
  /** Local peripheral advertisement name (default `"Astra Navi"`). */
  localName?: string;
  /** Whether to register an ANCS `LEAdvertisement1` when adapter supports it (default `true`). */
  advertise?: boolean;
  /** Python3 executable (default `"python3"`, injectable for graceful-degradation tests). */
  pythonBinary?: string;
  /** Timeout for startup & RPC calls in milliseconds (default `5000`). */
  requestTimeoutMs?: number;
  /** Bounded SIGTERM -> SIGKILL teardown ceiling in milliseconds (default `1500`). */
  stopTimeoutMs?: number;
  /** Optional platform override (defaults to `process.platform`; non-Linux returns unavailable cleanly without spawning). */
  platform?: NodeJS.Platform;
  /** Optional spawn override (useful for auditing zero `busctl` spawns). */
  spawnProcess?: typeof spawn;
  onInterfacesAdded?: (path: string, interfaces: Record<string, Record<string, unknown>>) => void;
  onInterfacesRemoved?: (path: string, interfaces: string[]) => void;
  onCharacteristicValue?: (path: string, value: Buffer) => void;
  onError?: (error: Error) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
}

export interface PersistentDbusStartResult {
  available: boolean;
  adapterPath: string | null;
  adapterPresentInSysfs: boolean;
  dbusReachable: boolean;
  advertised: boolean;
  code:
    | "ready"
    | "missing-python-dbus"
    | "dbus-connect-failed"
    | "bluez-unavailable"
    | "adapter-missing"
    | "spawn-failed"
    | "timeout";
  reason: string;
  objects: ManagedObjectsTree;
}

export interface PersistentDbusClientStats {
  workerSpawns: number;
  busctlSpawns: number;
  writeCalls: number;
  startNotifyCalls: number;
  stopNotifyCalls: number;
  interfacesAddedEvents: number;
  interfacesRemovedEvents: number;
  characteristicValueEvents: number;
}

export type BluezAncsRuntimeState = "stopped" | "active" | "paused" | "unavailable";

export type BluezAncsPauseReason = "hands-off" | "locked" | "hands-off-and-locked" | null;

export interface BluezAncsStateEvent {
  state: BluezAncsRuntimeState;
  running: boolean;
  paused: boolean;
  handsOff: boolean;
  locked: boolean;
  pauseReason: BluezAncsPauseReason;
  activeSessions: number;
  attachedDevices: string[];
  reason?: string;
  at: number;
}

export interface BluezAncsManagerOptions {
  senses: CompanionSenses;
  adapterName?: string;
  localName?: string;
  /** Optional `busctl` runner used only by `probe()` when explicitly injected. */
  runner?: BluezCommandRunner;
  /** D-Bus bus kind: `"system"` (default) or `"session"` (private `dbus-daemon` E2E). */
  bus?: DbusBusKind;
  /** Optional explicit D-Bus address (e.g. `DBUS_SESSION_BUS_ADDRESS` of a private test bus). */
  busAddress?: string;
  /** Target D-Bus service name (default `"org.bluez"`). */
  serviceName?: string;
  /** Register BlueZ `LEAdvertisement1` soliciting ANCS UUID (default `true`). */
  advertise?: boolean;
  /** Python3 executable for the persistent D-Bus GATT worker (default `"python3"`). */
  pythonBinary?: string;
  /** Optional platform override (defaults to `process.platform`; non-Linux degrades gracefully without spawning). */
  platform?: NodeJS.Platform;
  /** Optional spawn override passed to `PersistentDbusGattClient`. */
  spawnProcess?: typeof spawn;
  /** Initial fail-closed `handsOff` state (default `false`). */
  handsOff?: boolean;
  /** Initial fail-closed vault/session `locked` state (default `false`). */
  locked?: boolean;
  /** Request timeout for ANCS Data Source & D-Bus RPCs (default `5000 ms`). */
  requestTimeoutMs?: number;
  onError?: (error: Error) => void;
  onNotificationIngested?: AncsSessionOptions["onNotificationIngested"];
  onStateChange?: (event: BluezAncsStateEvent) => void;
  onDeviceAttached?: (device: BluezAncsCharacteristics) => void;
  onDeviceDetached?: (devicePath: string) => void;
}

export type { NotificationCategory, NotificationPriority };
