import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type {
  CompanionSenses,
  NotificationCategory,
  NotificationIntakeResult,
  NotificationPriority,
} from "./companionSenses.ts";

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

const execFileAsync = promisify(execFile);

export const ANCS_SERVICE_UUID = "7905f431-b5ce-4e99-a40f-4b1e122d00d0";
export const ANCS_SERVICE_UUID_UPPER = "7905F431-B5CE-4E99-A40F-4B1E122D00D0";
export const ANCS_NOTIFICATION_SOURCE_UUID = "9fbf120d-6301-42d9-8c58-25e699a21dbd";
export const ANCS_CONTROL_POINT_UUID = "69d1d8f3-45e1-49a8-9821-9bbdfdaad9d9";
export const ANCS_DATA_SOURCE_UUID = "22eac6e9-24d6-4bb5-be44-b36ace7c7bfb";

export const AncsEventId = {
  Added: 0,
  Modified: 1,
  Removed: 2,
} as const;
export type AncsEventIdValue = (typeof AncsEventId)[keyof typeof AncsEventId];

export const AncsEventFlag = {
  Silent: 1 << 0,
  Important: 1 << 1,
  PreExisting: 1 << 2,
  PositiveAction: 1 << 3,
  NegativeAction: 1 << 4,
} as const;

export const AncsCategoryId = {
  Other: 0,
  IncomingCall: 1,
  MissedCall: 2,
  Voicemail: 3,
  Social: 4,
  Schedule: 5,
  Email: 6,
  News: 7,
  HealthAndFitness: 8,
  BusinessAndFinance: 9,
  Location: 10,
  Entertainment: 11,
} as const;
export type AncsCategoryIdValue = (typeof AncsCategoryId)[keyof typeof AncsCategoryId];

export const AncsCommandId = {
  GetNotificationAttributes: 0,
  GetAppAttributes: 1,
  PerformNotificationAction: 2,
} as const;

export const AncsNotificationAttributeId = {
  AppIdentifier: 0,
  Title: 1,
  Subtitle: 2,
  Message: 3,
  MessageSize: 4,
  Date: 5,
  PositiveActionLabel: 6,
  NegativeActionLabel: 7,
} as const;
export type AncsNotificationAttributeIdValue =
  (typeof AncsNotificationAttributeId)[keyof typeof AncsNotificationAttributeId];

export const AncsAppAttributeId = {
  DisplayName: 0,
} as const;

export const AncsActionId = {
  Positive: 0,
  Negative: 1,
} as const;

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

const ANCS_CATEGORY_META: Record<
  number,
  { name: string; companion: NotificationCategory }
> = {
  [AncsCategoryId.Other]: { name: "Other", companion: "other" },
  [AncsCategoryId.IncomingCall]: { name: "IncomingCall", companion: "call" },
  [AncsCategoryId.MissedCall]: { name: "MissedCall", companion: "call" },
  [AncsCategoryId.Voicemail]: { name: "Voicemail", companion: "call" },
  [AncsCategoryId.Social]: { name: "Social", companion: "social" },
  [AncsCategoryId.Schedule]: { name: "Schedule", companion: "reminder" },
  [AncsCategoryId.Email]: { name: "Email", companion: "email" },
  [AncsCategoryId.News]: { name: "News", companion: "other" },
  [AncsCategoryId.HealthAndFitness]: { name: "HealthAndFitness", companion: "other" },
  [AncsCategoryId.BusinessAndFinance]: { name: "BusinessAndFinance", companion: "other" },
  [AncsCategoryId.Location]: { name: "Location", companion: "other" },
  [AncsCategoryId.Entertainment]: { name: "Entertainment", companion: "other" },
};

const KNOWN_IOS_APP_NAMES: Record<string, string> = {
  "com.apple.MobileSMS": "Messages",
  "com.apple.mobilemail": "Mail",
  "com.apple.mobilephone": "Phone",
  "com.apple.facetime": "FaceTime",
  "com.apple.mobilecal": "Calendar",
  "com.apple.reminders": "Reminders",
  "com.apple.mobiletimer": "Clock",
  "net.whatsapp.WhatsApp": "WhatsApp",
  "org.whispersystems.signal": "Signal",
  "ph.telegra.Telegraph": "Telegram",
  "com.hammerandchisel.discord": "Discord",
  "com.tinyspeck.chatlyio": "Slack",
  "com.google.Gmail": "Gmail",
};

const ATTRIBUTES_WITH_MAX_LENGTH: ReadonlySet<number> = new Set([
  AncsNotificationAttributeId.Title,
  AncsNotificationAttributeId.Subtitle,
  AncsNotificationAttributeId.Message,
]);

export const DEFAULT_ANCS_ATTRIBUTES: readonly AncsAttributeSpec[] = [
  { id: AncsNotificationAttributeId.AppIdentifier },
  { id: AncsNotificationAttributeId.Title, maxLength: 120 },
  { id: AncsNotificationAttributeId.Subtitle, maxLength: 120 },
  { id: AncsNotificationAttributeId.Message, maxLength: 300 },
  { id: AncsNotificationAttributeId.Date },
];

const MAX_DATA_SOURCE_BUFFER_BYTES = 16 * 1024;

export function mapAncsCategory(categoryId: number): {
  name: string;
  companionCategory: NotificationCategory;
} {
  const entry = ANCS_CATEGORY_META[categoryId] ?? { name: "Other", companion: "other" as const };
  return { name: entry.name, companionCategory: entry.companion };
}

export function friendlyIosAppName(appIdentifier: string, displayName?: string): string {
  const cleanDisplay = displayName?.trim();
  if (cleanDisplay) return cleanDisplay;
  const known = KNOWN_IOS_APP_NAMES[appIdentifier];
  if (known) return known;
  const parts = appIdentifier.split(".").filter(Boolean);
  return parts[parts.length - 1] ?? (appIdentifier || "iOS");
}

/** Parses ANCS `yyyyMMdd'T'HHmmSS` local timestamp into an ISO-8601 string, or undefined if malformed. */
export function parseAncsDate(raw: string): string | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(raw.trim());
  if (!m) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return undefined;
  }
  const date = new Date(year, month - 1, day, hour, minute, second);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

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

/** Encodes an 8-byte ANCS Notification Source packet (useful for round-trips and GATT harnesses). */
export function encodeAncsNotificationSource(input: {
  eventId: AncsEventIdValue;
  eventFlags?: number;
  categoryId: number;
  categoryCount?: number;
  notificationUid: number;
}): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeUInt8(input.eventId & 0xff, 0);
  buf.writeUInt8((input.eventFlags ?? 0) & 0xff, 1);
  buf.writeUInt8(input.categoryId & 0xff, 2);
  buf.writeUInt8((input.categoryCount ?? 1) & 0xff, 3);
  buf.writeUInt32LE(input.notificationUid >>> 0, 4);
  return buf;
}

/**
 * Builds an ANCS Control Point `GetNotificationAttributes` (CommandID 0) command buffer.
 */
export function buildGetNotificationAttributesCommand(
  notificationUid: number,
  attributes: readonly AncsAttributeSpec[] = DEFAULT_ANCS_ATTRIBUTES,
): Buffer {
  if (!Number.isInteger(notificationUid) || notificationUid < 0 || notificationUid > 0xffffffff) {
    throw new Error(`Invalid ANCS NotificationUID: ${notificationUid}`);
  }
  const parts: Buffer[] = [];
  const header = Buffer.alloc(5);
  header.writeUInt8(AncsCommandId.GetNotificationAttributes, 0);
  header.writeUInt32LE(notificationUid >>> 0, 1);
  parts.push(header);

  for (const attr of attributes) {
    if (ATTRIBUTES_WITH_MAX_LENGTH.has(attr.id)) {
      const b = Buffer.alloc(3);
      b.writeUInt8(attr.id & 0xff, 0);
      const maxLen = Math.max(1, Math.min(0xffff, Math.trunc(attr.maxLength ?? 256)));
      b.writeUInt16LE(maxLen, 1);
      parts.push(b);
    } else {
      const b = Buffer.alloc(1);
      b.writeUInt8(attr.id & 0xff, 0);
      parts.push(b);
    }
  }
  return Buffer.concat(parts);
}

/** Builds an ANCS Control Point `GetAppAttributes` (CommandID 1) command buffer. */
export function buildGetAppAttributesCommand(
  appIdentifier: string,
  attributeIds: readonly number[] = [AncsAppAttributeId.DisplayName],
): Buffer {
  const idBytes = Buffer.from(appIdentifier.replaceAll("\u0000", ""), "utf8");
  const tail = Buffer.from(attributeIds.map((id) => id & 0xff));
  return Buffer.concat([
    Buffer.from([AncsCommandId.GetAppAttributes]),
    idBytes,
    Buffer.from([0x00]),
    tail,
  ]);
}

/** Builds an ANCS Control Point `PerformNotificationAction` (CommandID 2) command buffer. */
export function buildPerformNotificationActionCommand(
  notificationUid: number,
  action: "positive" | "negative",
): Buffer {
  const buf = Buffer.alloc(6);
  buf.writeUInt8(AncsCommandId.PerformNotificationAction, 0);
  buf.writeUInt32LE(notificationUid >>> 0, 1);
  buf.writeUInt8(action === "positive" ? AncsActionId.Positive : AncsActionId.Negative, 5);
  return buf;
}

/**
 * Encodes an ANCS Data Source `GetNotificationAttributes` TLV response buffer.
 * Matches iOS wire format: `[0x00][UID:4LE][AttrID:1][Len:2LE][Value:Len]...`
 */
export function encodeAncsDataSourceResponse(
  notificationUid: number,
  attributes: readonly { id: AncsNotificationAttributeIdValue; value: string }[],
): Buffer {
  const parts: Buffer[] = [];
  const header = Buffer.alloc(5);
  header.writeUInt8(AncsCommandId.GetNotificationAttributes, 0);
  header.writeUInt32LE(notificationUid >>> 0, 1);
  parts.push(header);
  for (const attr of attributes) {
    const valBytes = Buffer.from(attr.value, "utf8");
    const tlvHead = Buffer.alloc(3);
    tlvHead.writeUInt8(attr.id & 0xff, 0);
    tlvHead.writeUInt16LE(valBytes.length, 1);
    parts.push(tlvHead, valBytes);
  }
  return Buffer.concat(parts);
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
    this.buffer = Buffer.alloc(0);
    this.expectedUid = notificationUid >>> 0;
    this.expectedAttrIds = attributes.map((a) => a.id);
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
    this.expectedUid = null;
    this.expectedAttrIds = [];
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

    // Consume parsed response bytes cleanly (keeping any trailing bytes if coalesced).
    this.buffer = this.buffer.subarray(offset);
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
  onNotificationIngested?: (
    event: AncsNotificationSourceEvent,
    attrs: AncsNotificationAttributes,
    result: NotificationIntakeResult,
  ) => void;
  onNotificationRemoved?: (uid: number) => void;
  onError?: (error: Error) => void;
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

  constructor(options: AncsSessionOptions) {
    this.options = options;
    this.attributes = options.attributes ?? DEFAULT_ANCS_ATTRIBUTES;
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
    if (this.inFlight) {
      clearTimeout(this.inFlight.timer);
      this.inFlight = null;
    }
    this.pendingQueue.length = 0;
    this.assembler.reset();
    await this.options.transport.close?.();
  }

  private handleNotificationSourcePacket(packet: Buffer): void {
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
    if (!this.started || this.inFlight) return;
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
      await this.options.transport.writeControlPoint(cmd);
    } catch (error) {
      if (this.inFlight?.event.notificationUid === next.notificationUid) {
        clearTimeout(this.inFlight.timer);
        this.inFlight = null;
        this.assembler.reset();
      }
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
      void this.pumpNext();
    }
  }

  private handleDataSourceChunk(chunk: Buffer): void {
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

// ---------- Linux BlueZ D-Bus Availability & BLE Peripheral / GATT Manager ----------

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

const defaultBluezRunner: BluezCommandRunner = async (program, args, timeoutMs = 5000) => {
  const res = await execFileAsync(program, args, {
    timeout: timeoutMs,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: res.stdout, stderr: res.stderr };
};

/** Probes Linux BlueZ D-Bus + `/sys/class/bluetooth/hci0` hardware presence without shell interpolation. */
export async function probeBluezAvailability(options: {
  adapterName?: string;
  runner?: BluezCommandRunner;
} = {}): Promise<BluezAvailability> {
  const adapterName = /^[a-z0-9]{2,12}$/i.test(options.adapterName ?? "hci0")
    ? (options.adapterName ?? "hci0")
    : "hci0";
  const adapterPresentInSysfs = existsSync(`/sys/class/bluetooth/${adapterName}`);
  const runner = options.runner ?? defaultBluezRunner;

  try {
    const { stdout } = await runner(
      "busctl",
      [
        "--system",
        "--json=short",
        "call",
        "org.bluez",
        "/",
        "org.freedesktop.DBus.ObjectManager",
        "GetManagedObjects",
      ],
      4000,
    );
    const hasAdapter = stdout.includes(`/org/bluez/${adapterName}`);
    return {
      available: hasAdapter,
      adapterPath: hasAdapter ? `/org/bluez/${adapterName}` : null,
      adapterPresentInSysfs,
      dbusReachable: true,
      reason: hasAdapter
        ? `BlueZ adapter /org/bluez/${adapterName} is online.`
        : `BlueZ D-Bus is reachable, but /org/bluez/${adapterName} was not found.`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] ?? "busctl failed" : String(error);
    return {
      available: false,
      adapterPath: null,
      adapterPresentInSysfs,
      dbusReachable: false,
      reason: adapterPresentInSysfs
        ? `Hardware ${adapterName} detected in sysfs, but BlueZ system D-Bus is unreachable (${message}).`
        : `No BlueZ adapter available (${message}).`,
    };
  }
}

/**
 * Extracts ANCS GATT characteristic D-Bus object paths from a BlueZ `GetManagedObjects` JSON tree.
 */
export function findBluezAncsCharacteristics(
  managedObjects: Record<string, Record<string, Record<string, unknown>>>,
): BluezAncsCharacteristics[] {
  const servicesByPath = new Map<string, { devicePath: string; uuid: string }>();
  const deviceNames = new Map<string, string>();

  const unwrap = (val: unknown): unknown => {
    if (typeof val === "object" && val !== null && "data" in val) {
      return (val as { data: unknown }).data;
    }
    return val;
  };

  for (const [path, ifaces] of Object.entries(managedObjects)) {
    const dev = ifaces["org.bluez.Device1"];
    if (dev) {
      const alias = unwrap(dev["Alias"]) ?? unwrap(dev["Name"]) ?? "iPhone";
      deviceNames.set(path, String(alias));
    }
    const svc = ifaces["org.bluez.GattService1"];
    if (svc) {
      const uuid = String(unwrap(svc["UUID"]) ?? "").toLowerCase();
      const devicePath = String(unwrap(svc["Device"]) ?? "");
      if (uuid === ANCS_SERVICE_UUID && devicePath) {
        servicesByPath.set(path, { devicePath, uuid });
      }
    }
  }

  const found: BluezAncsCharacteristics[] = [];
  for (const [servicePath, { devicePath }] of servicesByPath) {
    let notifPath = "";
    let ctrlPath = "";
    let dataPath = "";
    for (const [path, ifaces] of Object.entries(managedObjects)) {
      const ch = ifaces["org.bluez.GattCharacteristic1"];
      if (!ch) continue;
      const parentSvc = String(unwrap(ch["Service"]) ?? "");
      if (parentSvc !== servicePath) continue;
      const uuid = String(unwrap(ch["UUID"]) ?? "").toLowerCase();
      if (uuid === ANCS_NOTIFICATION_SOURCE_UUID) notifPath = path;
      else if (uuid === ANCS_CONTROL_POINT_UUID) ctrlPath = path;
      else if (uuid === ANCS_DATA_SOURCE_UUID) dataPath = path;
    }
    if (notifPath && ctrlPath && dataPath) {
      found.push({
        devicePath,
        deviceName: deviceNames.get(devicePath) ?? "iPhone",
        notificationSourcePath: notifPath,
        controlPointPath: ctrlPath,
        dataSourcePath: dataPath,
      });
    }
  }
  return found;
}

/**
 * Parses a BlueZ `busctl --system monitor --json=short` line for `PropertiesChanged`
 * on `org.bluez.GattCharacteristic1` carrying a `Value` byte array.
 */
export function parseBluezCharacteristicSignal(
  line: string,
): { path: string; value: Buffer } | null {
  if (!line.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const msg = parsed as Record<string, unknown>;
  if (
    msg["type"] !== "signal" ||
    msg["interface"] !== "org.freedesktop.DBus.Properties" ||
    msg["member"] !== "PropertiesChanged"
  ) {
    return null;
  }
  const path = typeof msg["path"] === "string" ? msg["path"] : "";
  const payload = msg["payload"] as { data?: unknown[] } | undefined;
  if (!path || !Array.isArray(payload?.data)) return null;
  const [iface, changed] = payload.data;
  if (iface !== "org.bluez.GattCharacteristic1") return null;
  if (typeof changed !== "object" || changed === null) return null;
  const valProp = (changed as Record<string, unknown>)["Value"] as
    | { data?: unknown }
    | undefined;
  const rawBytes = valProp?.data;
  if (!Array.isArray(rawBytes) || rawBytes.length === 0) return null;
  const bytes = rawBytes.map((n) => Number(n) & 0xff);
  return { path, value: Buffer.from(bytes) };
}

export interface BluezAncsManagerOptions {
  senses: CompanionSenses;
  adapterName?: string;
  localName?: string;
  runner?: BluezCommandRunner;
  onError?: (error: Error) => void;
  onNotificationIngested?: AncsSessionOptions["onNotificationIngested"];
}

/**
 * Linux BlueZ D-Bus ANCS peripheral advertiser & GATT client manager.
 *
 * Advertises ANCS solicitation UUID (`7905F431-B5CE-4E99-A40F-4B1E122D00D0`) via
 * `org.bluez.LEAdvertisingManager1`, subscribes to Notification Source & Data Source
 * characteristics via `org.bluez.GattCharacteristic1.StartNotify` + `busctl monitor`,
 * and routes every iOS notification through `CompanionSenses`.
 */
export class BluezAncsManager {
  private readonly options: BluezAncsManagerOptions;
  private readonly adapterName: string;
  private readonly localName: string;
  private readonly runner: BluezCommandRunner;
  private readonly sessions = new Map<string, AncsClientSession>();
  private monitorProcess: ChildProcess | null = null;
  private advertiserProcess: ChildProcess | null = null;
  private running = false;
  private lastProbe: BluezAvailability | null = null;

  constructor(options: BluezAncsManagerOptions) {
    this.options = options;
    this.adapterName = /^[a-z0-9]{2,12}$/i.test(options.adapterName ?? "hci0")
      ? (options.adapterName ?? "hci0")
      : "hci0";
    this.localName = (options.localName ?? "Astra Navi").replace(/[^A-Za-z0-9 _-]/g, "").slice(0, 24) || "Astra Navi";
    this.runner = options.runner ?? defaultBluezRunner;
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

  status(): {
    running: boolean;
    activeSessions: number;
    availability: BluezAvailability | null;
    solicitationUuid: string;
  } {
    return {
      running: this.running,
      activeSessions: this.sessions.size,
      availability: this.lastProbe,
      solicitationUuid: ANCS_SERVICE_UUID_UPPER,
    };
  }

  async probe(): Promise<BluezAvailability> {
    this.lastProbe = await probeBluezAvailability({
      adapterName: this.adapterName,
      runner: this.runner,
    });
    return this.lastProbe;
  }

  /**
   * Starts BlueZ ANCS discovery & monitoring when BlueZ is reachable on the system D-Bus.
   * Returns availability details cleanly without crashing when BlueZ/hardware is absent.
   */
  async start(): Promise<BluezAvailability> {
    const avail = await this.probe();
    if (!avail.available) return avail;
    if (this.running) return avail;
    this.running = true;

    await this.attachConnectedIosDevices().catch((error) => {
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
    });
    this.startDbusMonitor();
    this.startBluezSolicitationAdvertiser();
    return avail;
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.monitorProcess) {
      this.monitorProcess.kill("SIGTERM");
      this.monitorProcess = null;
    }
    if (this.advertiserProcess) {
      this.advertiserProcess.kill("SIGTERM");
      this.advertiserProcess = null;
    }
    for (const session of this.sessions.values()) {
      await session.stop().catch(() => undefined);
    }
    this.sessions.clear();
  }

  /** Attaches a custom `AncsGattTransport` (e.g. local virtual GATT harness or bridged BLE). */
  attachTransport(transport: AncsGattTransport): AncsClientSession {
    const existing = this.sessions.get(transport.deviceId);
    if (existing) void existing.stop();
    const session = new AncsClientSession({
      senses: this.options.senses,
      transport,
      onNotificationIngested: this.options.onNotificationIngested,
      onError: this.options.onError,
    });
    this.sessions.set(transport.deviceId, session);
    session.start();
    return session;
  }

  private readonly notifListeners = new Map<string, (buf: Buffer) => void>();
  private readonly dataListeners = new Map<string, (buf: Buffer) => void>();

  private async attachConnectedIosDevices(): Promise<void> {
    const { stdout } = await this.runner(
      "busctl",
      [
        "--system",
        "--json=short",
        "call",
        "org.bluez",
        "/",
        "org.freedesktop.DBus.ObjectManager",
        "GetManagedObjects",
      ],
      5000,
    );
    const parsed = JSON.parse(stdout) as { data?: unknown[] };
    const objects = parsed.data?.[0];
    if (typeof objects !== "object" || objects === null) return;
    const found = findBluezAncsCharacteristics(
      objects as Record<string, Record<string, Record<string, unknown>>>,
    );

    for (const entry of found) {
      if (this.sessions.has(entry.devicePath)) continue;
      // Enable notifications on Notification Source and Data Source characteristics.
      await this.runner("busctl", [
        "--system",
        "call",
        "org.bluez",
        entry.notificationSourcePath,
        "org.bluez.GattCharacteristic1",
        "StartNotify",
      ]);
      await this.runner("busctl", [
        "--system",
        "call",
        "org.bluez",
        entry.dataSourcePath,
        "org.bluez.GattCharacteristic1",
        "StartNotify",
      ]);

      const transport: AncsGattTransport = {
        deviceId: entry.devicePath.replace(/[^A-Za-z0-9_-]/g, "_"),
        deviceName: entry.deviceName,
        writeControlPoint: async (data: Buffer) => {
          const byteArgs = [...data].map((b) => String(b));
          await this.runner("busctl", [
            "--system",
            "call",
            "org.bluez",
            entry.controlPointPath,
            "org.bluez.GattCharacteristic1",
            "WriteValue",
            "aya{sv}",
            String(byteArgs.length),
            ...byteArgs,
            "0",
          ]);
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
          await this.runner("busctl", [
            "--system",
            "call",
            "org.bluez",
            entry.notificationSourcePath,
            "org.bluez.GattCharacteristic1",
            "StopNotify",
          ]).catch(() => undefined);
          await this.runner("busctl", [
            "--system",
            "call",
            "org.bluez",
            entry.dataSourcePath,
            "org.bluez.GattCharacteristic1",
            "StopNotify",
          ]).catch(() => undefined);
        },
      };
      this.attachTransport(transport);
    }
  }

  private startDbusMonitor(): void {
    if (this.monitorProcess) return;
    const child = spawn(
      "busctl",
      [
        "--system",
        "monitor",
        "--json=short",
        "--match",
        "type='signal',sender='org.bluez',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged'",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    this.monitorProcess = child;
    let pending = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      pending += chunk;
      let cut: number;
      while ((cut = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, cut).trim();
        pending = pending.slice(cut + 1);
        const sig = parseBluezCharacteristicSignal(line);
        if (!sig) continue;
        this.notifListeners.get(sig.path)?.(sig.value);
        this.dataListeners.get(sig.path)?.(sig.value);
      }
      if (pending.length > 131_072) pending = "";
    });
    child.on("error", () => {
      if (this.monitorProcess === child) this.monitorProcess = null;
    });
    child.on("exit", () => {
      if (this.monitorProcess === child) this.monitorProcess = null;
    });
  }

  /**
   * Registers an `org.bluez.LEAdvertisement1` soliciting ANCS UUID via python3/dbus-python
   * or PyGObject if installed on Linux (fixed inline script, zero shell interpolation).
   */
  private startBluezSolicitationAdvertiser(): void {
    if (this.advertiserProcess) return;
    const spec = this.advertisementSpec();
    const pyScript = [
      "import sys",
      "adapter_path, local_name, solicit_uuid = sys.argv[1], sys.argv[2], sys.argv[3]",
      "try:",
      "    import dbus, dbus.service, dbus.mainloop.glib",
      "    from gi.repository import GLib",
      "except Exception:",
      "    sys.exit(0)",
      "dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)",
      "bus = dbus.SystemBus()",
      "AD_PATH = '/app/astranavi/ancs_ad0'",
      "class AncsAd(dbus.service.Object):",
      "    def __init__(self, bus, path):",
      "        super().__init__(bus, path)",
      "    @dbus.service.method('org.freedesktop.DBus.Properties', in_signature='s', out_signature='a{sv}')",
      "    def GetAll(self, iface):",
      "        if iface != 'org.bluez.LEAdvertisement1': return {}",
      "        return {",
      "            'Type': 'peripheral',",
      "            'LocalName': local_name,",
      "            'SolicitUUIDs': dbus.Array([solicit_uuid], signature='s'),",
      "            'Discoverable': dbus.Boolean(True),",
      "        }",
      "    @dbus.service.method('org.bluez.LEAdvertisement1')",
      "    def Release(self): pass",
      "ad = AncsAd(bus, AD_PATH)",
      "mgr = dbus.Interface(bus.get_object('org.bluez', adapter_path), 'org.bluez.LEAdvertisingManager1')",
      "mgr.RegisterAdvertisement(AD_PATH, {}, reply_handler=lambda: None, error_handler=lambda e: sys.exit(1))",
      "GLib.MainLoop().run()",
    ].join("\n");

    const child = spawn("python3", ["-c", pyScript, spec.adapterPath, spec.localName, ANCS_SERVICE_UUID_UPPER], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    this.advertiserProcess = child;
    child.on("error", () => {
      if (this.advertiserProcess === child) this.advertiserProcess = null;
    });
    child.on("exit", () => {
      if (this.advertiserProcess === child) this.advertiserProcess = null;
    });
  }
}
