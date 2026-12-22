import {
  defaultBluezRunner,
  findBluezAncsCharacteristics,
  parseBluezCharacteristicSignal,
  probeBluezAvailability,
} from "./ancs/bluezHelpers.ts";
import { PersistentDbusGattClient } from "./ancs/persistentDbusClient.ts";
import {
  ANCS_SERVICE_UUID,
  ANCS_SERVICE_UUID_UPPER,
  ANCS_NOTIFICATION_SOURCE_UUID,
  ANCS_CONTROL_POINT_UUID,
  ANCS_DATA_SOURCE_UUID,
  AncsActionId,
  AncsAppAttributeId,
  AncsCategoryId,
  AncsCommandId,
  AncsEventFlag,
  AncsEventId,
  AncsNotificationAttributeId,
  DEFAULT_ANCS_ATTRIBUTES,
  MAX_DATA_SOURCE_BUFFER_BYTES,
  buildGetAppAttributesCommand,
  buildGetNotificationAttributesCommand,
  buildPerformNotificationActionCommand,
  encodeAncsDataSourceResponse,
  encodeAncsNotificationSource,
  friendlyIosAppName,
  mapAncsCategory,
  parseAncsDate,
} from "./ancs/protocol.ts";
import type {
  AncsAppAttributes,
  AncsAttributeSpec,
  AncsCategoryIdValue,
  AncsEventIdValue,
  AncsGattTransport,
  AncsNotificationAttributeIdValue,
  AncsNotificationAttributes,
  AncsNotificationSourceEvent,
  AncsSessionOptions,
  BluezAncsCharacteristics,
  BluezAncsManagerOptions,
  BluezAncsPauseReason,
  BluezAncsRuntimeState,
  BluezAncsStateEvent,
  BluezAvailability,
  BluezCommandRunner,
  DbusBusKind,
  ManagedObjectsTree,
  NotificationPriority,
  PersistentDbusClientStats,
  PersistentDbusGattClientOptions,
  PersistentDbusStartResult,
} from "./ancs/types.ts";

/**
 * Apple Notification Center Service (ANCS) v1.1 Binary Protocol + Linux BlueZ BLE Manager.
 *
 * Implements the complete Apple ANCS specification over BLE GATT:
 * - Service / Solicitation UUID: `7905F431-B5CE-4E99-A40F-4B1E122D00D0`
 * - Notification Source (Notify): `9FBF120D-6301-42D9-8C58-25E699A21DBD`
 * - Control Point (Write):        `69D1D8F3-45E1-49A8-9821-9BBDFDAAD9D9`
 * - Data Source (Notify):         `22EAC6E9-24D6-4BB5-BE44-B36ACE7C7BFB`
 *
 * Received iOS notifications feed directly into `CompanionSenses.receiveNotification()` with
 * `source: "ios-ancs"`, sharing the exact same Do-Not-Disturb / Game Mode queue, privacy
 * redaction (`NEVER_READ_BY_DEFAULT`), and post-match flush pipeline as Android.
 */

export {
  ANCS_SERVICE_UUID,
  ANCS_SERVICE_UUID_UPPER,
  ANCS_NOTIFICATION_SOURCE_UUID,
  ANCS_CONTROL_POINT_UUID,
  ANCS_DATA_SOURCE_UUID,
  AncsEventId,
  AncsEventFlag,
  AncsCategoryId,
  AncsCommandId,
  AncsNotificationAttributeId,
  AncsAppAttributeId,
  AncsActionId,
  DEFAULT_ANCS_ATTRIBUTES,
  mapAncsCategory,
  friendlyIosAppName,
  parseAncsDate,
  encodeAncsNotificationSource,
  buildGetNotificationAttributesCommand,
  buildGetAppAttributesCommand,
  buildPerformNotificationActionCommand,
  encodeAncsDataSourceResponse,
  probeBluezAvailability,
  findBluezAncsCharacteristics,
  parseBluezCharacteristicSignal,
  PersistentDbusGattClient,
};

export type {
  AncsEventIdValue,
  AncsCategoryIdValue,
  AncsNotificationAttributeIdValue,
  AncsNotificationSourceEvent,
  AncsAttributeSpec,
  AncsNotificationAttributes,
  AncsAppAttributes,
  AncsGattTransport,
  AncsSessionOptions,
  BluezAvailability,
  BluezAncsCharacteristics,
  BluezCommandRunner,
  DbusBusKind,
  ManagedObjectsTree,
  PersistentDbusGattClientOptions,
  PersistentDbusStartResult,
  PersistentDbusClientStats,
  BluezAncsRuntimeState,
  BluezAncsPauseReason,
  BluezAncsStateEvent,
  BluezAncsManagerOptions,
};

/**
 * Parses an 8-byte ANCS Notification Source characteristic notification packet.
 * Throws when packet length != 8 or EventID is outside 0..2.
 */
export function parseAncsNotificationSource(packet: Uint8Array): AncsNotificationSourceEvent {
  const buf = Buffer.from(packet);
  if (buf.length !== 8) {
    throw new Error(`ANCS Notification Source packet must be exactly 8 bytes, got ${buf.length}.`);
  }
  const eventIdRaw = buf.readUInt8(0);
  if (eventIdRaw > 2) {
    throw new Error(`Unknown ANCS EventID ${eventIdRaw}.`);
  }
  const eventId = eventIdRaw as AncsEventIdValue;
  const eventKind =
    eventId === AncsEventId.Added
      ? "added"
      : eventId === AncsEventId.Modified
        ? "modified"
        : "removed";
  const eventFlags = buf.readUInt8(1);
  const categoryId = buf.readUInt8(2);
  const categoryCount = buf.readUInt8(3);
  const notificationUid = buf.readUInt32LE(4);
  const mapped = mapAncsCategory(categoryId);

  return {
    eventId,
    eventKind,
    eventFlags,
    silent: (eventFlags & AncsEventFlag.Silent) !== 0,
    important: (eventFlags & AncsEventFlag.Important) !== 0,
    preExisting: (eventFlags & AncsEventFlag.PreExisting) !== 0,
    positiveAction: (eventFlags & AncsEventFlag.PositiveAction) !== 0,
    negativeAction: (eventFlags & AncsEventFlag.NegativeAction) !== 0,
    categoryId,
    categoryName: mapped.name,
    companionCategory: mapped.companionCategory,
    categoryCount,
    notificationUid,
  };
}

/**
 * Stateful BLE Data Source TLV reassembler.
 * Handles arbitrary BLE ATT MTU fragmentation (including splits mid-header or mid-UTF8 string)
 * and yields complete `AncsNotificationAttributes` once all expected attributes arrive.
 */
export class AncsDataSourceAssembler {
  private buffer: Buffer = Buffer.alloc(0);
  private expectedUid: number | null = null;
  private expectedAttrIds: readonly number[] = [];

  expectNotificationAttributes(
    notificationUid: number,
    attributes: readonly AncsAttributeSpec[] = DEFAULT_ANCS_ATTRIBUTES,
  ): void {
    if (this.buffer.length > 0) this.buffer.fill(0);
    this.buffer = Buffer.alloc(0);
    this.expectedUid = notificationUid >>> 0;
    this.expectedAttrIds = attributes.map((a) => a.id);
  }

  reset(): void {
    if (this.buffer.length > 0) this.buffer.fill(0);
    this.buffer = Buffer.alloc(0);
    this.expectedUid = null;
    this.expectedAttrIds = [];
  }

  /** Number of currently buffered Data Source bytes in RAM (0 after reset/pause). */
  get bufferedBytes(): number {
    return this.buffer.length;
  }

  /**
   * Appends one BLE Data Source notification chunk. Returns the parsed notification attributes
   * once all expected TLVs are complete, or `null` while waiting for more BLE fragments.
   */
  pushChunk(chunk: Uint8Array): AncsNotificationAttributes | null {
    if (this.expectedUid === null || this.expectedAttrIds.length === 0) {
      return null;
    }
    const next = Buffer.concat([this.buffer, Buffer.from(chunk)]);
    if (next.length > MAX_DATA_SOURCE_BUFFER_BYTES) {
      this.reset();
      throw new Error("ANCS Data Source response exceeded 16 KiB safety ceiling.");
    }
    this.buffer = next;

    if (this.buffer.length < 5) return null;
    const cmdId = this.buffer.readUInt8(0);
    if (cmdId !== AncsCommandId.GetNotificationAttributes) {
      this.reset();
      throw new Error(`Unexpected ANCS Data Source CommandID ${cmdId}.`);
    }
    const uid = this.buffer.readUInt32LE(1);
    if (uid !== this.expectedUid) {
      this.reset();
      throw new Error(
        `ANCS Data Source UID mismatch: expected ${this.expectedUid}, received ${uid}.`,
      );
    }

    let offset = 5;
    const found = new Map<number, string>();
    for (let i = 0; i < this.expectedAttrIds.length; i += 1) {
      if (offset + 3 > this.buffer.length) return null; // need more fragments
      const attrId = this.buffer.readUInt8(offset);
      const len = this.buffer.readUInt16LE(offset + 1);
      offset += 3;
      if (offset + len > this.buffer.length) return null; // need more fragments
      const text = this.buffer.subarray(offset, offset + len).toString("utf8");
      offset += len;
      found.set(attrId, text);
    }

    // Consume parsed response bytes cleanly (zeroing consumed slice and keeping any trailing bytes if coalesced).
    const trailing = offset < this.buffer.length ? Buffer.from(this.buffer.subarray(offset)) : Buffer.alloc(0);
    this.buffer.fill(0);
    this.buffer = trailing;
    const finishedUid = this.expectedUid;
    this.expectedUid = null;
    this.expectedAttrIds = [];

    const rawSize = found.get(AncsNotificationAttributeId.MessageSize);
    const parsedSize = rawSize !== undefined ? Number(rawSize) : undefined;
    const dateRaw = found.get(AncsNotificationAttributeId.Date);
    const timestampIso = dateRaw ? parseAncsDate(dateRaw) : undefined;

    return {
      notificationUid: finishedUid,
      appIdentifier: found.get(AncsNotificationAttributeId.AppIdentifier) ?? "",
      title: found.get(AncsNotificationAttributeId.Title) ?? "",
      subtitle: found.get(AncsNotificationAttributeId.Subtitle) ?? "",
      message: found.get(AncsNotificationAttributeId.Message) ?? "",
      ...(parsedSize !== undefined && Number.isFinite(parsedSize)
        ? { messageSize: parsedSize }
        : {}),
      ...(dateRaw ? { dateRaw } : {}),
      ...(timestampIso ? { timestampIso } : {}),
      ...(found.has(AncsNotificationAttributeId.PositiveActionLabel)
        ? { positiveActionLabel: found.get(AncsNotificationAttributeId.PositiveActionLabel) }
        : {}),
      ...(found.has(AncsNotificationAttributeId.NegativeActionLabel)
        ? { negativeActionLabel: found.get(AncsNotificationAttributeId.NegativeActionLabel) }
        : {}),
    };
  }
}

/**
 * Serialized ANCS GATT client session that subscribes to Notification Source, fetches
 * notification attributes via Control Point + Data Source TLV reassembly, and routes
 * every received iOS notification through `CompanionSenses` (same DND/Game Mode pipeline!).
 */
export class AncsClientSession {
  private readonly options: AncsSessionOptions;
  private readonly attributes: readonly AncsAttributeSpec[];
  private readonly assembler = new AncsDataSourceAssembler();
  private readonly pendingQueue: AncsNotificationSourceEvent[] = [];
  private readonly removedUids = new Set<number>();
  private inFlight: {
    event: AncsNotificationSourceEvent;
    timer: NodeJS.Timeout;
  } | null = null;
  private unsubNotif: (() => void) | null = null;
  private unsubData: (() => void) | null = null;
  private started = false;
  private paused = false;
  private pauseReason: string | null = null;

  constructor(options: AncsSessionOptions) {
    this.options = options;
    this.attributes = options.attributes ?? DEFAULT_ANCS_ATTRIBUTES;
    this.paused = options.paused === true;
    this.pauseReason = this.paused ? (options.pauseReason ?? "paused") : null;
  }

  get deviceId(): string {
    return this.options.transport.deviceId;
  }

  get deviceName(): string {
    return this.options.transport.deviceName;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  get pendingCount(): number {
    return this.pendingQueue.length + (this.inFlight ? 1 : 0);
  }

  get bufferedAttributeBytes(): number {
    return this.assembler.bufferedBytes;
  }

  /**
   * Synchronously pauses or resumes ANCS ingestion & Control Point dispatch.
   * When paused, immediately clears all timers, drops pending notifications, and zeros
   * buffered Data Source attribute bytes in RAM (fail-closed < 1 ms).
   */
  setPaused(paused: boolean, reason?: string | null): void {
    this.paused = paused;
    this.pauseReason = paused ? (reason ?? "paused") : null;
    if (paused) {
      this.dropAndZeroPending();
    }
  }

  /** Drops all queued/in-flight notifications and zeros buffered TLV attribute bytes in RAM. */
  dropAndZeroPending(): void {
    if (this.inFlight) {
      clearTimeout(this.inFlight.timer);
      this.inFlight = null;
    }
    this.pendingQueue.length = 0;
    this.assembler.reset();
  }

  /** Writes a raw ANCS Control Point command, failing closed when paused or stopped. */
  async writeControlPoint(data: Buffer): Promise<void> {
    if (this.paused) {
      throw new Error(
        `Refused ANCS Control Point write: session paused (${this.pauseReason ?? "paused"}).`,
      );
    }
    if (!this.started) {
      throw new Error("Refused ANCS Control Point write: session is not started.");
    }
    await this.options.transport.writeControlPoint(data);
  }

  /** Dispatches a Positive or Negative ANCS notification action, failing closed when paused. */
  async performAction(notificationUid: number, action: "positive" | "negative"): Promise<void> {
    if (this.paused) {
      throw new Error(
        `Refused ANCS notification action: session paused (${this.pauseReason ?? "paused"}).`,
      );
    }
    const cmd = buildPerformNotificationActionCommand(notificationUid, action);
    await this.writeControlPoint(cmd);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.unsubNotif = this.options.transport.onNotificationSource((packet) => {
      this.handleNotificationSourcePacket(packet);
    });
    this.unsubData = this.options.transport.onDataSource((chunk) => {
      this.handleDataSourceChunk(chunk);
    });
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.unsubNotif?.();
    this.unsubData?.();
    this.unsubNotif = null;
    this.unsubData = null;
    this.dropAndZeroPending();
    await this.options.transport.close?.();
  }

  private handleNotificationSourcePacket(packet: Buffer): void {
    if (this.paused || !this.started) return;
    let event: AncsNotificationSourceEvent;
    try {
      event = parseAncsNotificationSource(packet);
    } catch (error) {
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    if (event.eventId === AncsEventId.Removed) {
      this.removedUids.add(event.notificationUid);
      if (this.removedUids.size > 500) {
        const oldest = this.removedUids.values().next().value;
        if (oldest !== undefined) this.removedUids.delete(oldest);
      }
      this.options.onNotificationRemoved?.(event.notificationUid);
      return;
    }

    if (event.preExisting && !this.options.includePreExisting) {
      return;
    }

    this.pendingQueue.push(event);
    if (this.pendingQueue.length > 64) this.pendingQueue.shift();
    void this.pumpNext();
  }

  private async pumpNext(): Promise<void> {
    if (!this.started || this.paused || this.inFlight) return;
    const next = this.pendingQueue.shift();
    if (!next) return;

    const timeoutMs = Math.max(500, Math.min(30_000, this.options.requestTimeoutMs ?? 4000));
    this.assembler.expectNotificationAttributes(next.notificationUid, this.attributes);

    const timer = setTimeout(() => {
      if (this.inFlight?.event.notificationUid === next.notificationUid) {
        this.inFlight = null;
        this.assembler.reset();
        this.options.onError?.(
          new Error(`Timed out waiting for ANCS Data Source for UID ${next.notificationUid}.`),
        );
        void this.pumpNext();
      }
    }, timeoutMs);
    timer.unref?.();

    this.inFlight = { event: next, timer };

    try {
      const cmd = buildGetNotificationAttributesCommand(next.notificationUid, this.attributes);
      if (this.paused || !this.started) {
        this.dropAndZeroPending();
        return;
      }
      await this.options.transport.writeControlPoint(cmd);
    } catch (error) {
      if (this.inFlight?.event.notificationUid === next.notificationUid) {
        clearTimeout(this.inFlight.timer);
        this.inFlight = null;
        this.assembler.reset();
      }
      if (!this.paused) {
        this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
        void this.pumpNext();
      }
    }
  }

  private handleDataSourceChunk(chunk: Buffer): void {
    if (this.paused || !this.started) return;
    const active = this.inFlight;
    if (!active) return;

    let attrs: AncsNotificationAttributes | null;
    try {
      attrs = this.assembler.pushChunk(chunk);
    } catch (error) {
      clearTimeout(active.timer);
      this.inFlight = null;
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
      void this.pumpNext();
      return;
    }

    if (!attrs) return;

    clearTimeout(active.timer);
    this.inFlight = null;
    if (this.paused || !this.started) return;

    const priority: NotificationPriority = active.event.important
      ? "high"
      : active.event.silent
        ? "low"
        : active.event.categoryId === AncsCategoryId.IncomingCall
          ? "urgent"
          : "default";

    const combinedText = [attrs.subtitle, attrs.message].filter(Boolean).join(" — ");
    const result = this.options.senses.receiveNotification(
      {
        id: `ancs-${this.options.transport.deviceId}-${attrs.notificationUid}-${active.event.eventId}`,
        app: friendlyIosAppName(attrs.appIdentifier),
        packageName: attrs.appIdentifier,
        title: attrs.title,
        text: combinedText,
        ...(attrs.timestampIso ? { timestamp: attrs.timestampIso } : {}),
        category: active.event.companionCategory,
        priority,
        source: "ios-ancs",
      },
      {
        id: this.options.transport.deviceId,
        name: this.options.transport.deviceName,
      },
    );

    this.options.onNotificationIngested?.(active.event, attrs, result);
    void this.pumpNext();
  }
}

/**
 * Linux BlueZ D-Bus ANCS peripheral advertiser & persistent GATT client manager.
 *
 * Uses a single long-lived `PersistentDbusGattClient` (`python3` + `dbus` + `GLib`) to:
 * - Advertise ANCS solicitation UUID (`7905F431-B5CE-4E99-A40F-4B1E122D00D0`),
 * - Dynamically hot-attach/detach paired iOS devices via `ObjectManager.InterfacesAdded` /
 *   `InterfacesRemoved` (including iPhones connecting after daemon startup),
 * - Execute all GATT `StartNotify`, `StopNotify`, and `WriteValue` calls directly over the
 *   persistent D-Bus proxy (ZERO per-write `busctl` subprocesses),
 * - Enforce an immediate (< 50 ms) fail-closed `handsOff` & `locked` gate that suppresses all
 *   incoming notifications, rejects all Control Point writes/actions, and zeros buffered RAM,
 * - Route every iOS notification through `CompanionSenses` with zero disk persistence.
 */
export class BluezAncsManager {
  private readonly options: BluezAncsManagerOptions;
  private readonly adapterName: string;
  private readonly localName: string;
  private readonly runner: BluezCommandRunner;
  private readonly sessions = new Map<string, AncsClientSession>();
  private readonly bluezDevices = new Map<
    string,
    { deviceId: string; chars: BluezAncsCharacteristics }
  >();
  private readonly attachingDevices = new Set<string>();
  private readonly managedObjects = new Map<string, Record<string, Record<string, unknown>>>();
  private readonly notifListeners = new Map<string, (buf: Buffer) => void>();
  private readonly dataListeners = new Map<string, (buf: Buffer) => void>();
  private persistentClient: PersistentDbusGattClient | null = null;
  private running = false;
  private handsOff = false;
  private locked = false;
  private lastProbe: BluezAvailability | null = null;
  private busctlSpawnCount = 0;

  constructor(options: BluezAncsManagerOptions) {
    this.options = options;
    this.adapterName = /^[a-z0-9]{2,12}$/i.test(options.adapterName ?? "hci0")
      ? (options.adapterName ?? "hci0")
      : "hci0";
    this.localName =
      (options.localName ?? "Astra Navi").replace(/[^A-Za-z0-9 _-]/g, "").slice(0, 24) ||
      "Astra Navi";
    this.runner = options.runner ?? defaultBluezRunner;
    this.handsOff = options.handsOff === true;
    this.locked = options.locked === true;
  }

  /** Specification of the LEAdvertisement1 payload soliciting ANCS from paired iOS devices. */
  advertisementSpec(): {
    adapterPath: string;
    type: "peripheral";
    localName: string;
    solicitUuids: readonly string[];
    serviceUuids: readonly string[];
  } {
    return {
      adapterPath: `/org/bluez/${this.adapterName}`,
      type: "peripheral",
      localName: this.localName,
      solicitUuids: [ANCS_SERVICE_UUID_UPPER],
      serviceUuids: [ANCS_SERVICE_UUID_UPPER],
    };
  }

  get isRunning(): boolean {
    return this.running;
  }

  get isHandsOff(): boolean {
    return this.handsOff;
  }

  get isLocked(): boolean {
    return this.locked;
  }

  get isPaused(): boolean {
    return this.handsOff || this.locked;
  }

  pauseReason(): BluezAncsPauseReason {
    if (this.handsOff && this.locked) return "hands-off-and-locked";
    if (this.handsOff) return "hands-off";
    if (this.locked) return "locked";
    return null;
  }

  /**
   * Immediate fail-closed `handsOff` gate (< 50 ms).
   * When `true`, immediately suppresses all incoming ANCS notifications, refuses all GATT Control
   * Point writes & actions, drops/zeros buffered pending notification attributes in RAM, and emits
   * a clean paused state event.
   */
  setHandsOff(off: boolean): void {
    const next = Boolean(off);
    if (this.handsOff === next) return;
    this.handsOff = next;
    this.applyPauseGateChange();
  }

  /**
   * Immediate fail-closed vault/session lock gate (< 50 ms).
   * When `true`, immediately suppresses all incoming ANCS notifications, refuses all GATT Control
   * Point writes & actions, drops/zeros buffered pending notification attributes in RAM, and emits
   * a clean paused state event.
   */
  setLocked(locked: boolean): void {
    const next = Boolean(locked);
    if (this.locked === next) return;
    this.locked = next;
    this.applyPauseGateChange();
  }

  status(): {
    running: boolean;
    state: BluezAncsRuntimeState;
    paused: boolean;
    handsOff: boolean;
    locked: boolean;
    pauseReason: BluezAncsPauseReason;
    activeSessions: number;
    attachedDevices: string[];
    availability: BluezAvailability | null;
    solicitationUuid: string;
    transportMode: "persistent-dbus" | "idle";
    busctlSpawnCount: number;
    workerPid: number | null;
    workerStats: PersistentDbusClientStats | null;
  } {
    const state: BluezAncsRuntimeState = this.isPaused
      ? "paused"
      : this.running
        ? "active"
        : this.lastProbe && !this.lastProbe.available
          ? "unavailable"
          : "stopped";
    return {
      running: this.running,
      state,
      paused: this.isPaused,
      handsOff: this.handsOff,
      locked: this.locked,
      pauseReason: this.pauseReason(),
      activeSessions: this.sessions.size,
      attachedDevices: [...this.bluezDevices.keys()],
      availability: this.lastProbe,
      solicitationUuid: ANCS_SERVICE_UUID_UPPER,
      transportMode: this.persistentClient?.isRunning ? "persistent-dbus" : "idle",
      busctlSpawnCount: this.busctlSpawnCount,
      workerPid: this.persistentClient?.pid ?? null,
      workerStats: this.persistentClient ? this.persistentClient.stats : null,
    };
  }

  async probe(): Promise<BluezAvailability> {
    if (this.persistentClient?.isRunning && this.lastProbe) {
      return this.lastProbe;
    }
    if (this.options.runner) {
      this.busctlSpawnCount += 1;
      this.lastProbe = await probeBluezAvailability({
        adapterName: this.adapterName,
        runner: this.runner,
      });
      return this.lastProbe;
    }
    const tempClient = new PersistentDbusGattClient({
      ...(this.options.bus ? { bus: this.options.bus } : {}),
      ...(this.options.busAddress ? { busAddress: this.options.busAddress } : {}),
      ...(this.options.serviceName ? { serviceName: this.options.serviceName } : {}),
      adapterName: this.adapterName,
      localName: this.localName,
      advertise: false,
      ...(this.options.pythonBinary ? { pythonBinary: this.options.pythonBinary } : {}),
      ...(this.options.platform ? { platform: this.options.platform } : {}),
      ...(this.options.spawnProcess ? { spawnProcess: this.options.spawnProcess } : {}),
      ...(this.options.requestTimeoutMs ? { requestTimeoutMs: this.options.requestTimeoutMs } : {}),
    });
    const res = await tempClient.start();
    await tempClient.stop();
    this.lastProbe = {
      available: res.available,
      adapterPath: res.adapterPath,
      adapterPresentInSysfs: res.adapterPresentInSysfs,
      dbusReachable: res.dbusReachable,
      reason: res.reason,
    };
    return this.lastProbe;
  }

  /**
   * Starts the persistent D-Bus GATT ANCS worker, hot-attaching already-connected iOS devices
   * AND listening live for `InterfacesAdded` / `InterfacesRemoved` / `PropertiesChanged`.
   * Gracefully degrades without throwing when `dbus-python`/`gi` or BlueZ `hci0` is absent.
   */
  async start(): Promise<BluezAvailability> {
    if (this.running && this.lastProbe) {
      return this.lastProbe;
    }

    const platform = this.options.platform ?? process.platform;
    if (platform !== "linux") {
      this.running = false;
      this.persistentClient = null;
      this.lastProbe = {
        available: false,
        adapterPath: null,
        adapterPresentInSysfs: false,
        dbusReachable: false,
        reason: `BlueZ ANCS is only supported on Linux (current platform: ${platform}).`,
      };
      this.emitStateChange("unavailable", this.lastProbe.reason);
      return this.lastProbe;
    }

    const client = new PersistentDbusGattClient({
      ...(this.options.bus ? { bus: this.options.bus } : {}),
      ...(this.options.busAddress ? { busAddress: this.options.busAddress } : {}),
      ...(this.options.serviceName ? { serviceName: this.options.serviceName } : {}),
      adapterName: this.adapterName,
      localName: this.localName,
      advertise: this.options.advertise !== false,
      ...(this.options.pythonBinary ? { pythonBinary: this.options.pythonBinary } : {}),
      ...(this.options.platform ? { platform: this.options.platform } : {}),
      ...(this.options.spawnProcess ? { spawnProcess: this.options.spawnProcess } : {}),
      ...(this.options.requestTimeoutMs ? { requestTimeoutMs: this.options.requestTimeoutMs } : {}),
      onInterfacesAdded: (path, interfaces) => {
        this.handleInterfacesAdded(path, interfaces);
      },
      onInterfacesRemoved: (path, interfaces) => {
        this.handleInterfacesRemoved(path, interfaces);
      },
      onCharacteristicValue: (path, value) => {
        this.handleCharacteristicValue(path, value);
      },
      onError: (error) => {
        this.options.onError?.(error);
      },
      onExit: () => {
        if (this.persistentClient === client && this.running) {
          this.running = false;
          this.emitStateChange("unavailable", "Persistent D-Bus GATT worker exited unexpectedly.");
        }
      },
    });

    const started = await client.start();
    this.lastProbe = {
      available: started.available,
      adapterPath: started.adapterPath,
      adapterPresentInSysfs: started.adapterPresentInSysfs,
      dbusReachable: started.dbusReachable,
      reason: started.reason,
    };

    if (!started.available) {
      this.running = false;
      this.persistentClient = null;
      this.emitStateChange("unavailable", started.reason);
      return this.lastProbe;
    }

    this.persistentClient = client;
    this.running = true;
    this.managedObjects.clear();
    for (const [path, ifaces] of Object.entries(started.objects)) {
      this.managedObjects.set(path, { ...ifaces });
    }

    await this.reconcileBluezDevices().catch((error) => {
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
    });

    this.emitStateChange(this.isPaused ? "paused" : "active", started.reason);
    return this.lastProbe;
  }

  async stop(): Promise<void> {
    this.running = false;
    const activeSessions = [...this.sessions.values()];
    this.sessions.clear();
    this.bluezDevices.clear();
    this.attachingDevices.clear();
    this.managedObjects.clear();
    this.notifListeners.clear();
    this.dataListeners.clear();

    for (const session of activeSessions) {
      await session.stop().catch(() => undefined);
    }

    const client = this.persistentClient;
    this.persistentClient = null;
    if (client) {
      await client.stop().catch(() => undefined);
    }

    this.emitStateChange("stopped");
  }

  /** Attaches a custom `AncsGattTransport` (e.g. local virtual GATT harness or bridged BLE). */
  attachTransport(transport: AncsGattTransport): AncsClientSession {
    const existing = this.sessions.get(transport.deviceId);
    if (existing) void existing.stop();
    const session = new AncsClientSession({
      senses: this.options.senses,
      transport,
      paused: this.isPaused,
      pauseReason: this.pauseReason(),
      ...(this.options.requestTimeoutMs ? { requestTimeoutMs: this.options.requestTimeoutMs } : {}),
      onNotificationIngested: this.options.onNotificationIngested,
      onError: this.options.onError,
    });
    this.sessions.set(transport.deviceId, session);
    session.start();
    return session;
  }

  /** Dispatches a Positive or Negative ANCS action to an attached device, failing closed if paused. */
  async performAction(
    deviceId: string,
    notificationUid: number,
    action: "positive" | "negative",
  ): Promise<void> {
    if (this.isPaused) {
      throw new Error(
        `Refused ANCS Control Point action: paused (${this.pauseReason() ?? "paused"}).`,
      );
    }
    const session = this.sessions.get(deviceId);
    if (!session) {
      throw new Error(`No attached ANCS session for device "${deviceId}".`);
    }
    await session.performAction(notificationUid, action);
  }

  /** Writes raw bytes to an attached device's ANCS Control Point, failing closed if paused. */
  async writeControlPoint(deviceId: string, data: Buffer): Promise<void> {
    if (this.isPaused) {
      throw new Error(
        `Refused ANCS Control Point write: paused (${this.pauseReason() ?? "paused"}).`,
      );
    }
    const session = this.sessions.get(deviceId);
    if (!session) {
      throw new Error(`No attached ANCS session for device "${deviceId}".`);
    }
    await session.writeControlPoint(data);
  }

  /** Returns an attached session by `deviceId` (or BlueZ `devicePath`). */
  getSession(deviceIdOrPath: string): AncsClientSession | undefined {
    const direct = this.sessions.get(deviceIdOrPath);
    if (direct) return direct;
    const bluez = this.bluezDevices.get(deviceIdOrPath);
    return bluez ? this.sessions.get(bluez.deviceId) : undefined;
  }

  private applyPauseGateChange(): void {
    const paused = this.isPaused;
    const reason = this.pauseReason();
    for (const session of this.sessions.values()) {
      session.setPaused(paused, reason);
    }
    if (paused) {
      this.emitStateChange("paused", reason ?? undefined);
    } else {
      if (this.running) {
        void this.reconcileBluezDevices().catch((error) => {
          this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
        });
        this.emitStateChange("active");
      } else {
        this.emitStateChange("stopped");
      }
    }
  }

  private emitStateChange(state: BluezAncsRuntimeState, reason?: string): void {
    this.options.onStateChange?.({
      state,
      running: this.running,
      paused: this.isPaused,
      handsOff: this.handsOff,
      locked: this.locked,
      pauseReason: this.pauseReason(),
      activeSessions: this.sessions.size,
      attachedDevices: [...this.bluezDevices.keys()],
      ...(reason ? { reason } : {}),
      at: Date.now(),
    });
  }

  private handleCharacteristicValue(path: string, value: Buffer): void {
    if (this.isPaused || !this.running) {
      value.fill(0);
      return;
    }
    this.notifListeners.get(path)?.(value);
    this.dataListeners.get(path)?.(value);
  }

  private handleInterfacesAdded(
    path: string,
    interfaces: Record<string, Record<string, unknown>>,
  ): void {
    const existing = this.managedObjects.get(path) ?? {};
    this.managedObjects.set(path, { ...existing, ...interfaces });
    if (this.running) {
      void this.reconcileBluezDevices().catch((error) => {
        this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
      });
    }
  }

  private handleInterfacesRemoved(path: string, interfaces: string[]): void {
    const existing = this.managedObjects.get(path);
    if (existing) {
      const removed = new Set(interfaces);
      const remainingEntries = Object.entries(existing).filter(([key]) => !removed.has(key));
      if (remainingEntries.length === 0) {
        this.managedObjects.delete(path);
      } else {
        this.managedObjects.set(path, Object.fromEntries(remainingEntries));
      }
    }
    // If a parent device or service path lost its Device1/GattService1 interface, prune child objects too.
    if (
      interfaces.includes("org.bluez.Device1") ||
      interfaces.includes("org.bluez.GattService1")
    ) {
      const prefix = `${path}/`;
      for (const key of [...this.managedObjects.keys()]) {
        if (key.startsWith(prefix)) {
          this.managedObjects.delete(key);
        }
      }
    }
    if (this.running) {
      void this.reconcileBluezDevices().catch((error) => {
        this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
      });
    }
  }

  private async reconcileBluezDevices(): Promise<void> {
    const client = this.persistentClient;
    if (!this.running || !client?.isRunning) return;

    const snapshot: ManagedObjectsTree = {};
    for (const [path, ifaces] of this.managedObjects) {
      snapshot[path] = ifaces;
    }
    const discovered = findBluezAncsCharacteristics(snapshot);
    const discoveredByDevice = new Map<string, BluezAncsCharacteristics>();
    for (const entry of discovered) {
      discoveredByDevice.set(entry.devicePath, entry);
    }

    // 1. Detach any previously attached BlueZ device whose ANCS characteristics were removed.
    for (const [devicePath, attached] of [...this.bluezDevices.entries()]) {
      if (!discoveredByDevice.has(devicePath)) {
        this.bluezDevices.delete(devicePath);
        const session = this.sessions.get(attached.deviceId);
        this.sessions.delete(attached.deviceId);
        if (session) {
          await session.stop().catch(() => undefined);
        }
        this.options.onDeviceDetached?.(devicePath);
      }
    }

    // 2. While paused (handsOff/locked), do not call StartNotify or attach new live streams.
    if (this.isPaused) return;

    // 3. Hot-attach newly discovered ANCS devices via persistent D-Bus proxies (0 busctl spawns).
    for (const [devicePath, entry] of discoveredByDevice) {
      if (this.bluezDevices.has(devicePath) || this.attachingDevices.has(devicePath)) continue;
      this.attachingDevices.add(devicePath);
      let startedNotif = false;
      let startedData = false;
      try {
        await client.startNotify(entry.notificationSourcePath);
        startedNotif = true;
        if (!this.running || this.persistentClient !== client || this.isPaused) {
          await client.stopNotify(entry.notificationSourcePath).catch(() => undefined);
          continue;
        }
        await client.startNotify(entry.dataSourcePath);
        startedData = true;
        // Re-verify running, unpaused, and that device + all ANCS chars are still present in managedObjects.
        const currentSnapshot: ManagedObjectsTree = {};
        for (const [p, ifaces] of this.managedObjects) {
          currentSnapshot[p] = ifaces;
        }
        const stillPresent =
          this.managedObjects.has(devicePath) &&
          findBluezAncsCharacteristics(currentSnapshot).some((d) => d.devicePath === devicePath);
        if (!this.running || this.persistentClient !== client || this.isPaused || !stillPresent) {
          await client.stopNotify(entry.notificationSourcePath).catch(() => undefined);
          await client.stopNotify(entry.dataSourcePath).catch(() => undefined);
          continue;
        }
        const deviceId = entry.devicePath.replace(/[^A-Za-z0-9_-]/g, "_");
        const transport: AncsGattTransport = {
          deviceId,
          deviceName: entry.deviceName,
          writeControlPoint: async (data: Buffer) => {
            if (this.isPaused) {
              throw new Error(
                `Refused ANCS Control Point write: paused (${this.pauseReason() ?? "paused"}).`,
              );
            }
            if (!this.running || this.persistentClient !== client || !client.isRunning) {
              throw new Error("Refused ANCS Control Point write: persistent D-Bus client stopped.");
            }
            await client.writeValue(entry.controlPointPath, data);
          },
          onNotificationSource: (listener) => {
            this.notifListeners.set(entry.notificationSourcePath, listener);
            return () => this.notifListeners.delete(entry.notificationSourcePath);
          },
          onDataSource: (listener) => {
            this.dataListeners.set(entry.dataSourcePath, listener);
            return () => this.dataListeners.delete(entry.dataSourcePath);
          },
          close: async () => {
            this.notifListeners.delete(entry.notificationSourcePath);
            this.dataListeners.delete(entry.dataSourcePath);
            if (client.isRunning) {
              await client.stopNotify(entry.notificationSourcePath).catch(() => undefined);
              await client.stopNotify(entry.dataSourcePath).catch(() => undefined);
            }
          },
        };
        this.bluezDevices.set(devicePath, { deviceId, chars: entry });
        this.attachTransport(transport);
        this.options.onDeviceAttached?.(entry);
      } catch (error) {
        if (startedNotif) {
          await client.stopNotify(entry.notificationSourcePath).catch(() => undefined);
        }
        if (startedData) {
          await client.stopNotify(entry.dataSourcePath).catch(() => undefined);
        }
        this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
      } finally {
        this.attachingDevices.delete(devicePath);
      }
    }
  }
}

export type AncsSubsystemOptions = BluezAncsManagerOptions;

export interface AncsSubsystem {
  readonly manager: BluezAncsManager;
  start(): Promise<BluezAvailability>;
  stop(): Promise<void>;
  setHandsOff(off: boolean): void;
  setLocked(locked: boolean): void;
  performAction(
    deviceId: string,
    notificationUid: number,
    action: "positive" | "negative",
  ): Promise<void>;
  attachTransport(transport: AncsGattTransport): AncsClientSession;
  status(): ReturnType<BluezAncsManager["status"]>;
}

/**
 * Clean 3-line wiring factory for integrating live persistent D-Bus ANCS into `src/daemon/runtime.ts`.
 */
export function createAncsSubsystem(options: AncsSubsystemOptions): AncsSubsystem {
  const manager = new BluezAncsManager(options);
  return {
    manager,
    start: () => manager.start(),
    stop: () => manager.stop(),
    setHandsOff: (off: boolean) => manager.setHandsOff(off),
    setLocked: (locked: boolean) => manager.setLocked(locked),
    performAction: (deviceId, notificationUid, action) =>
      manager.performAction(deviceId, notificationUid, action),
    attachTransport: (transport) => manager.attachTransport(transport),
    status: () => manager.status(),
  };
}
