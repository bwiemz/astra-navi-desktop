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

// ---------- Persistent D-Bus GATT Worker (Zero per-write busctl spawns) ----------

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

const DBUS_OBJECT_PATH_RE = /^\/(?:[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)*)?$/;
const DBUS_SERVICE_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_WORKER_IPC_LINE_BYTES = 2 * 1024 * 1024;

/**
 * Single long-lived Python3 `dbus` + `gi.repository.GLib` NDJSON GATT worker script.
 * - Subscribes to `InterfacesAdded`, `InterfacesRemoved`, and `PropertiesChanged` BEFORE
 *   calling `GetManagedObjects` (eliminates startup race conditions).
 * - Executes `StartNotify`, `StopNotify`, `WriteValue`, and `GetManagedObjects` over persistent
 *   D-Bus proxies (ZERO per-write `busctl` subprocesses!).
 * - Handles `SIGTERM` / `SIGINT` / stdin EOF cleanly with zero orphan processes.
 */
const PERSISTENT_DBUS_GATT_WORKER_PY = [
  "import argparse, base64, json, os, signal, sys",
  "parser = argparse.ArgumentParser()",
  "parser.add_argument('--bus', choices=['system', 'session'], default='system')",
  "parser.add_argument('--bus-address', default='')",
  "parser.add_argument('--service', default='org.bluez')",
  "parser.add_argument('--adapter', default='/org/bluez/hci0')",
  "parser.add_argument('--advertise', action='store_true')",
  "parser.add_argument('--local-name', default='Astra Navi')",
  "parser.add_argument('--solicit-uuid', default='7905F431-B5CE-4E99-A40F-4B1E122D00D0')",
  "args = parser.parse_args()",
  "",
  "def emit(obj):",
  "    try:",
  "        sys.stdout.write(json.dumps(obj, separators=(',', ':')) + '\\n')",
  "        sys.stdout.flush()",
  "    except Exception:",
  "        pass",
  "",
  "try:",
  "    import dbus",
  "    import dbus.bus",
  "    import dbus.service",
  "    import dbus.mainloop.glib",
  "    from gi.repository import GLib",
  "except Exception as exc:",
  "    emit({'type': 'unavailable', 'code': 'missing-python-dbus', 'dbusReachable': False, 'reason': f'Python dbus/GLib bindings unavailable: {exc}'})",
  "    sys.exit(0)",
  "",
  "def to_json_val(val, depth=0):",
  "    if depth > 8:",
  "        return str(val)",
  "    if isinstance(val, (bool, dbus.Boolean)):",
  "        return bool(val)",
  "    if isinstance(val, (int, dbus.Byte, dbus.Int16, dbus.UInt16, dbus.Int32, dbus.UInt32, dbus.Int64, dbus.UInt64)):",
  "        return int(val)",
  "    if isinstance(val, (float, dbus.Double)):",
  "        return float(val)",
  "    if isinstance(val, (str, dbus.String, dbus.ObjectPath, dbus.Signature)):",
  "        return str(val)",
  "    if isinstance(val, (dict, dbus.Dictionary)):",
  "        return {str(k): to_json_val(v, depth + 1) for k, v in val.items()}",
  "    if isinstance(val, (list, tuple, dbus.Array, dbus.Struct)):",
  "        return [to_json_val(item, depth + 1) for item in val]",
  "    return str(val)",
  "",
  "dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)",
  "try:",
  "    if args.bus_address:",
  "        bus = dbus.bus.BusConnection(args.bus_address)",
  "    elif args.bus == 'session':",
  "        bus = dbus.SessionBus()",
  "    else:",
  "        bus = dbus.SystemBus()",
  "except Exception as exc:",
  "    emit({'type': 'unavailable', 'code': 'dbus-connect-failed', 'dbusReachable': False, 'reason': f'Failed to connect to D-Bus ({args.bus}): {exc}'})",
  "    sys.exit(0)",
  "",
  "loop = GLib.MainLoop()",
  "char_proxies = {}",
  "ad_registered = False",
  "ad_obj = None",
  "ad_path = '/app/astranavi/ancs_ad0'",
  "",
  "def get_char_iface(path):",
  "    iface = char_proxies.get(path)",
  "    if iface is None:",
  "        obj = bus.get_object(args.service, path, introspect=False)",
  "        iface = dbus.Interface(obj, 'org.bluez.GattCharacteristic1')",
  "        char_proxies[path] = iface",
  "    return iface",
  "",
  "def on_interfaces_added(object_path, interfaces_and_properties):",
  "    try:",
  "        emit({'type': 'interfaces_added', 'path': str(object_path), 'interfaces': to_json_val(interfaces_and_properties)})",
  "    except Exception as exc:",
  "        emit({'type': 'error', 'error': str(exc)})",
  "",
  "def on_interfaces_removed(object_path, interfaces):",
  "    try:",
  "        path_str = str(object_path)",
  "        iface_list = [str(i) for i in interfaces]",
  "        if 'org.bluez.GattCharacteristic1' in iface_list:",
  "            char_proxies.pop(path_str, None)",
  "        for existing in list(char_proxies.keys()):",
  "            if existing == path_str or existing.startswith(path_str + '/'):",
  "                char_proxies.pop(existing, None)",
  "        emit({'type': 'interfaces_removed', 'path': path_str, 'interfaces': iface_list})",
  "    except Exception as exc:",
  "        emit({'type': 'error', 'error': str(exc)})",
  "",
  "def on_properties_changed(iface, changed, invalidated, path=None):",
  "    try:",
  "        if str(iface) != 'org.bluez.GattCharacteristic1':",
  "            return",
  "        if 'Value' not in changed:",
  "            return",
  "        raw = bytes(int(b) & 0xff for b in changed['Value'])",
  "        if not raw:",
  "            return",
  "        emit({'type': 'characteristic_value', 'path': str(path or ''), 'valueBase64': base64.b64encode(raw).decode('ascii')})",
  "    except Exception as exc:",
  "        emit({'type': 'error', 'error': str(exc)})",
  "",
  "# Subscribe to ObjectManager + PropertiesChanged signals BEFORE initial enumeration.",
  "bus.add_signal_receiver(on_interfaces_added, signal_name='InterfacesAdded', dbus_interface='org.freedesktop.DBus.ObjectManager', bus_name=args.service)",
  "bus.add_signal_receiver(on_interfaces_removed, signal_name='InterfacesRemoved', dbus_interface='org.freedesktop.DBus.ObjectManager', bus_name=args.service)",
  "bus.add_signal_receiver(on_properties_changed, signal_name='PropertiesChanged', dbus_interface='org.freedesktop.DBus.Properties', bus_name=args.service, path_keyword='path')",
  "",
  "try:",
  "    root_obj = bus.get_object(args.service, '/', introspect=False)",
  "    obj_mgr = dbus.Interface(root_obj, 'org.freedesktop.DBus.ObjectManager')",
  "    raw_objects = obj_mgr.GetManagedObjects()",
  "except Exception as exc:",
  "    emit({'type': 'unavailable', 'code': 'bluez-unavailable', 'dbusReachable': True, 'reason': f'BlueZ ObjectManager unreachable ({exc})'})",
  "    sys.exit(0)",
  "",
  "objects_json = to_json_val(raw_objects)",
  "if args.adapter not in objects_json:",
  "    emit({'type': 'unavailable', 'code': 'adapter-missing', 'dbusReachable': True, 'reason': f'BlueZ D-Bus is reachable, but {args.adapter} was not found.'})",
  "    sys.exit(0)",
  "",
  "if args.advertise:",
  "    try:",
  "        class AncsAd(dbus.service.Object):",
  "            def __init__(self, conn, path):",
  "                super().__init__(conn, path)",
  "            @dbus.service.method('org.freedesktop.DBus.Properties', in_signature='s', out_signature='a{sv}')",
  "            def GetAll(self, iface):",
  "                if iface != 'org.bluez.LEAdvertisement1':",
  "                    return {}",
  "                return {",
  "                    'Type': 'peripheral',",
  "                    'LocalName': args.local_name,",
  "                    'SolicitUUIDs': dbus.Array([args.solicit_uuid], signature='s'),",
  "                    'Discoverable': dbus.Boolean(True),",
  "                }",
  "            @dbus.service.method('org.bluez.LEAdvertisement1')",
  "            def Release(self):",
  "                pass",
  "        ad_obj = AncsAd(bus, ad_path)",
  "        ad_mgr = dbus.Interface(bus.get_object(args.service, args.adapter, introspect=False), 'org.bluez.LEAdvertisingManager1')",
  "        ad_mgr.RegisterAdvertisement(dbus.ObjectPath(ad_path), dbus.Dictionary({}, signature='sv'), reply_handler=lambda: None, error_handler=lambda _e: None)",
  "        ad_registered = True",
  "    except Exception:",
  "        ad_registered = False",
  "",
  "def cleanup_and_quit(*_args):",
  "    if ad_registered:",
  "        try:",
  "            ad_mgr = dbus.Interface(bus.get_object(args.service, args.adapter, introspect=False), 'org.bluez.LEAdvertisingManager1')",
  "            ad_mgr.UnregisterAdvertisement(dbus.ObjectPath(ad_path))",
  "        except Exception:",
  "            pass",
  "    if loop.is_running():",
  "        loop.quit()",
  "    return False",
  "",
  "try:",
  "    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, cleanup_and_quit)",
  "    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGINT, cleanup_and_quit)",
  "except Exception:",
  "    signal.signal(signal.SIGTERM, lambda *_: cleanup_and_quit())",
  "    signal.signal(signal.SIGINT, lambda *_: cleanup_and_quit())",
  "",
  "def handle_command(req):",
  "    req_id = req.get('id')",
  "    cmd = req.get('cmd')",
  "    def ok(result=None):",
  "        emit({'type': 'reply', 'id': req_id, 'ok': True, 'result': result})",
  "    def fail(err):",
  "        emit({'type': 'reply', 'id': req_id, 'ok': False, 'error': str(err)})",
  "    try:",
  "        if cmd == 'shutdown':",
  "            ok(True)",
  "            GLib.idle_add(cleanup_and_quit)",
  "            return",
  "        if cmd == 'get_managed_objects':",
  "            obj_mgr.GetManagedObjects(reply_handler=lambda objs: ok(to_json_val(objs)), error_handler=fail)",
  "            return",
  "        path = req.get('path')",
  "        if not isinstance(path, str) or not path.startswith('/'):",
  "            fail('Invalid D-Bus object path')",
  "            return",
  "        iface = get_char_iface(path)",
  "        if cmd == 'start_notify':",
  "            iface.StartNotify(reply_handler=lambda *_r: ok(True), error_handler=fail)",
  "            return",
  "        if cmd == 'stop_notify':",
  "            iface.StopNotify(reply_handler=lambda *_r: ok(True), error_handler=fail)",
  "            return",
  "        if cmd == 'write_value':",
  "            raw = base64.b64decode(req.get('valueBase64', ''))",
  "            byte_arr = dbus.Array([dbus.Byte(b) for b in raw], signature='y')",
  "            raw_opts = req.get('options') or {}",
  "            dbus_opts = dbus.Dictionary({str(k): v for k, v in raw_opts.items()}, signature='sv')",
  "            iface.WriteValue(byte_arr, dbus_opts, signature='aya{sv}', reply_handler=lambda *_r: ok(True), error_handler=fail)",
  "            return",
  "        fail(f'Unknown command: {cmd}')",
  "    except Exception as exc:",
  "        fail(exc)",
  "",
  "stdin_fd = sys.stdin.fileno()",
  "os.set_blocking(stdin_fd, False)",
  "stdin_buf = b''",
  "def on_stdin(fd, cond):",
  "    global stdin_buf",
  "    if cond & (GLib.IO_HUP | GLib.IO_ERR):",
  "        cleanup_and_quit()",
  "        return False",
  "    try:",
  "        while True:",
  "            chunk = os.read(fd, 65536)",
  "            if not chunk:",
  "                cleanup_and_quit()",
  "                return False",
  "            stdin_buf += chunk",
  "            while b'\\n' in stdin_buf:",
  "                line, stdin_buf = stdin_buf.split(b'\\n', 1)",
  "                text = line.decode('utf-8', errors='replace').strip()",
  "                if not text:",
  "                    continue",
  "                try:",
  "                    req = json.loads(text)",
  "                    handle_command(req)",
  "                except Exception as exc:",
  "                    emit({'type': 'error', 'error': f'Invalid worker command: {exc}'})",
  "            if len(stdin_buf) > 1048576:",
  "                stdin_buf = b''",
  "    except BlockingIOError:",
  "        pass",
  "    except Exception:",
  "        cleanup_and_quit()",
  "        return False",
  "    return True",
  "",
  "GLib.io_add_watch(stdin_fd, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, on_stdin)",
  "emit({'type': 'ready', 'bus': args.bus, 'adapterPath': args.adapter, 'adapterOnline': True, 'advertised': ad_registered, 'dbusReachable': True, 'objects': objects_json})",
  "loop.run()",
].join("\n");

interface PendingWorkerRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Persistent D-Bus GATT client backed by a single long-lived Python3 `dbus`/`GLib` session
 * communicating over stdin/stdout NDJSON.
 *
 * Supports both `--bus=system` (production BlueZ) and `--bus=session` / custom `busAddress`
 * (live private `dbus-daemon` verification), hot-attaches/detaches devices via ObjectManager
 * `InterfacesAdded`/`InterfacesRemoved`, and executes all GATT writes directly over the
 * persistent D-Bus proxy with zero per-write `busctl` spawns.
 */
export class PersistentDbusGattClient {
  private readonly options: PersistentDbusGattClientOptions;
  private readonly bus: DbusBusKind;
  private readonly serviceName: string;
  private readonly adapterName: string;
  private readonly adapterPath: string;
  private readonly localName: string;
  private readonly pythonBinary: string;
  private readonly requestTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly spawnProcess: typeof spawn;
  private child: ChildProcess | null = null;
  private running = false;
  private stopping = false;
  private nextRpcId = 1;
  private readonly pendingRpcs = new Map<number, PendingWorkerRpc>();
  private readonly counters: PersistentDbusClientStats = {
    workerSpawns: 0,
    busctlSpawns: 0,
    writeCalls: 0,
    startNotifyCalls: 0,
    stopNotifyCalls: 0,
    interfacesAddedEvents: 0,
    interfacesRemovedEvents: 0,
    characteristicValueEvents: 0,
  };

  constructor(options: PersistentDbusGattClientOptions = {}) {
    this.options = options;
    this.bus = options.bus === "session" ? "session" : "system";
    this.serviceName =
      options.serviceName && DBUS_SERVICE_NAME_RE.test(options.serviceName)
        ? options.serviceName
        : "org.bluez";
    this.adapterName = /^[a-z0-9]{2,12}$/i.test(options.adapterName ?? "hci0")
      ? (options.adapterName ?? "hci0")
      : "hci0";
    this.adapterPath = `/org/bluez/${this.adapterName}`;
    this.localName =
      (options.localName ?? "Astra Navi").replace(/[^A-Za-z0-9 _-]/g, "").slice(0, 24) ||
      "Astra Navi";
    this.pythonBinary = options.pythonBinary ?? "python3";
    this.requestTimeoutMs = Math.max(500, Math.min(30_000, options.requestTimeoutMs ?? 5000));
    this.stopTimeoutMs = Math.max(200, Math.min(10_000, options.stopTimeoutMs ?? 1500));
    this.spawnProcess = options.spawnProcess ?? spawn;
  }

  get isRunning(): boolean {
    return this.running && this.child !== null && this.child.exitCode === null;
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get stats(): PersistentDbusClientStats {
    return { ...this.counters };
  }

  async start(): Promise<PersistentDbusStartResult> {
    const platform = this.options.platform ?? process.platform;
    if (platform !== "linux") {
      return {
        available: false,
        adapterPath: null,
        adapterPresentInSysfs: false,
        dbusReachable: false,
        advertised: false,
        code: "bluez-unavailable",
        reason: `BlueZ ANCS is only supported on Linux (current platform: ${platform}).`,
        objects: {},
      };
    }
    const adapterPresentInSysfs = existsSync(`/sys/class/bluetooth/${this.adapterName}`);
    if (this.isRunning) {
      const objects = await this.getManagedObjects();
      return {
        available: true,
        adapterPath: this.adapterPath,
        adapterPresentInSysfs,
        dbusReachable: true,
        advertised: this.options.advertise !== false,
        code: "ready",
        reason: `BlueZ adapter ${this.adapterPath} is online (persistent D-Bus session active).`,
        objects,
      };
    }

    this.stopping = false;
    const args: string[] = [
      "-u",
      "-c",
      PERSISTENT_DBUS_GATT_WORKER_PY,
      `--bus=${this.bus}`,
      `--service=${this.serviceName}`,
      `--adapter=${this.adapterPath}`,
      `--local-name=${this.localName}`,
      `--solicit-uuid=${ANCS_SERVICE_UUID_UPPER}`,
    ];
    if (this.options.busAddress) {
      args.push(`--bus-address=${this.options.busAddress}`);
    }
    if (this.options.advertise !== false) {
      args.push("--advertise");
    }

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (this.options.busAddress) {
      if (this.bus === "session") {
        env["DBUS_SESSION_BUS_ADDRESS"] = this.options.busAddress;
      } else {
        env["DBUS_SYSTEM_BUS_ADDRESS"] = this.options.busAddress;
      }
    }

    let child: ChildProcess;
    try {
      this.counters.workerSpawns += 1;
      child = this.spawnProcess(this.pythonBinary, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        available: false,
        adapterPath: null,
        adapterPresentInSysfs,
        dbusReachable: false,
        advertised: false,
        code: "spawn-failed",
        reason: `Failed to launch persistent D-Bus GATT worker (${msg}).`,
        objects: {},
      };
    }

    this.child = child;
    let stderrTail = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-1024);
    });

    return await new Promise<PersistentDbusStartResult>((resolveStart) => {
      let settled = false;
      let lineBuf = "";

      const finish = (result: PersistentDbusStartResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(startupTimer);
        if (!result.available) {
          this.running = false;
          void this.stop();
        }
        resolveStart(result);
      };

      const startupTimer = setTimeout(() => {
        finish({
          available: false,
          adapterPath: null,
          adapterPresentInSysfs,
          dbusReachable: false,
          advertised: false,
          code: "timeout",
          reason: `Persistent D-Bus GATT worker timed out during startup (${this.requestTimeoutMs} ms).`,
          objects: {},
        });
      }, this.requestTimeoutMs);
      startupTimer.unref?.();

      const processLine = (line: string): void => {
        if (!line) return;
        let msg: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(line);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
          msg = parsed as Record<string, unknown>;
        } catch {
          return;
        }
        const kind = msg["type"];
        if (kind === "ready") {
          this.running = true;
          const rawObjects = msg["objects"];
          const objects: ManagedObjectsTree =
            typeof rawObjects === "object" && rawObjects !== null && !Array.isArray(rawObjects)
              ? (rawObjects as ManagedObjectsTree)
              : {};
          finish({
            available: true,
            adapterPath: typeof msg["adapterPath"] === "string" ? msg["adapterPath"] : this.adapterPath,
            adapterPresentInSysfs,
            dbusReachable: true,
            advertised: msg["advertised"] === true,
            code: "ready",
            reason: `BlueZ adapter ${this.adapterPath} is online via persistent D-Bus session.`,
            objects,
          });
          return;
        }
        if (kind === "unavailable") {
          const codeRaw = msg["code"];
          const code: PersistentDbusStartResult["code"] =
            codeRaw === "missing-python-dbus" ||
            codeRaw === "dbus-connect-failed" ||
            codeRaw === "bluez-unavailable" ||
            codeRaw === "adapter-missing"
              ? codeRaw
              : "dbus-connect-failed";
          finish({
            available: false,
            adapterPath: null,
            adapterPresentInSysfs,
            dbusReachable: msg["dbusReachable"] === true,
            advertised: false,
            code,
            reason:
              typeof msg["reason"] === "string" && msg["reason"]
                ? msg["reason"]
                : `BlueZ persistent D-Bus unavailable (${code}).`,
            objects: {},
          });
          return;
        }
        if (kind === "reply") {
          const id = typeof msg["id"] === "number" ? msg["id"] : -1;
          const pending = this.pendingRpcs.get(id);
          if (!pending) return;
          this.pendingRpcs.delete(id);
          clearTimeout(pending.timer);
          if (msg["ok"] === true) {
            pending.resolve(msg["result"]);
          } else {
            pending.reject(
              new Error(typeof msg["error"] === "string" ? msg["error"] : "D-Bus worker RPC failed."),
            );
          }
          return;
        }
        if (kind === "interfaces_added") {
          const path = typeof msg["path"] === "string" ? msg["path"] : "";
          const interfaces = msg["interfaces"];
          if (path && typeof interfaces === "object" && interfaces !== null && !Array.isArray(interfaces)) {
            this.counters.interfacesAddedEvents += 1;
            this.options.onInterfacesAdded?.(
              path,
              interfaces as Record<string, Record<string, unknown>>,
            );
          }
          return;
        }
        if (kind === "interfaces_removed") {
          const path = typeof msg["path"] === "string" ? msg["path"] : "";
          const interfaces = Array.isArray(msg["interfaces"])
            ? msg["interfaces"].filter((i): i is string => typeof i === "string")
            : [];
          if (path) {
            this.counters.interfacesRemovedEvents += 1;
            this.options.onInterfacesRemoved?.(path, interfaces);
          }
          return;
        }
        if (kind === "characteristic_value") {
          const path = typeof msg["path"] === "string" ? msg["path"] : "";
          const valueBase64 = typeof msg["valueBase64"] === "string" ? msg["valueBase64"] : "";
          if (path && valueBase64) {
            const value = Buffer.from(valueBase64, "base64");
            if (value.length > 0) {
              this.counters.characteristicValueEvents += 1;
              this.options.onCharacteristicValue?.(path, value);
            }
          }
          return;
        }
        if (kind === "error") {
          const errMsg = typeof msg["error"] === "string" ? msg["error"] : "D-Bus worker error";
          this.options.onError?.(new Error(errMsg));
        }
      };

      child.stdin?.on("error", () => {
        // Ignore asynchronous EPIPE/broken-pipe errors when the worker exits during teardown or RPC.
      });
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        lineBuf += chunk;
        let cut: number;
        while ((cut = lineBuf.indexOf("\n")) !== -1) {
          const line = lineBuf.slice(0, cut).trim();
          lineBuf = lineBuf.slice(cut + 1);
          processLine(line);
        }
        if (lineBuf.length > MAX_WORKER_IPC_LINE_BYTES) {
          lineBuf = "";
        }
      });

      child.on("error", (error: Error) => {
        if (this.child === child) this.child = null;
        this.running = false;
        this.rejectAllPending(error);
        finish({
          available: false,
          adapterPath: null,
          adapterPresentInSysfs,
          dbusReachable: false,
          advertised: false,
          code: "spawn-failed",
          reason: `Failed to spawn persistent D-Bus GATT worker (${error.message}).`,
          objects: {},
        });
      });

      child.on("exit", (code, signal) => {
        if (this.child === child) this.child = null;
        this.running = false;
        this.rejectAllPending(
          new Error(`Persistent D-Bus GATT worker exited (code=${String(code)}, signal=${String(signal)}).`),
        );
        if (!settled) {
          const detail = stderrTail.trim().split("\n")[0] ?? `exit code ${String(code)}`;
          finish({
            available: false,
            adapterPath: null,
            adapterPresentInSysfs,
            dbusReachable: false,
            advertised: false,
            code: "dbus-connect-failed",
            reason: `Persistent D-Bus GATT worker exited before ready (${detail}).`,
            objects: {},
          });
        }
        if (!this.stopping) {
          this.options.onExit?.({ code, signal });
        }
      });
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.running = false;
    this.rejectAllPending(new Error("Persistent D-Bus GATT client stopped."));
    const child = this.child;
    this.child = null;
    if (!child) return;

    if (child.exitCode !== null) {
      return;
    }

    await new Promise<void>((resolveStop) => {
      let done = false;
      let killTimer: NodeJS.Timeout | null = null;
      let finalTimer: NodeJS.Timeout | null = null;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (killTimer !== null) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (finalTimer !== null) {
          clearTimeout(finalTimer);
          finalTimer = null;
        }
        resolveStop();
      };

      child.once("exit", finish);
      try {
        if (
          child.stdin &&
          !child.stdin.destroyed &&
          child.stdin.writable &&
          !child.stdin.writableEnded
        ) {
          child.stdin.write(`${JSON.stringify({ id: 0, cmd: "shutdown" })}\n`, () => undefined);
          child.stdin.end();
        }
      } catch {
        // Ignore broken pipe during teardown.
      }
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
        return;
      }

      killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already gone.
          }
        }
        // Final bounded fallback in case kernel exit notification lags.
        finalTimer = setTimeout(finish, 250);
        finalTimer.unref?.();
      }, this.stopTimeoutMs);
      killTimer.unref?.();
    });
  }

  async startNotify(charPath: string): Promise<void> {
    this.assertValidObjectPath(charPath);
    this.counters.startNotifyCalls += 1;
    await this.sendRpc({ cmd: "start_notify", path: charPath });
  }

  async stopNotify(charPath: string): Promise<void> {
    this.assertValidObjectPath(charPath);
    this.counters.stopNotifyCalls += 1;
    await this.sendRpc({ cmd: "stop_notify", path: charPath });
  }

  async writeValue(
    charPath: string,
    data: Buffer,
    options: Record<string, string | number | boolean> = {},
  ): Promise<void> {
    this.assertValidObjectPath(charPath);
    this.counters.writeCalls += 1;
    await this.sendRpc({
      cmd: "write_value",
      path: charPath,
      valueBase64: data.toString("base64"),
      options,
    });
  }

  async getManagedObjects(): Promise<ManagedObjectsTree> {
    const res = await this.sendRpc({ cmd: "get_managed_objects" });
    if (typeof res === "object" && res !== null && !Array.isArray(res)) {
      return res as ManagedObjectsTree;
    }
    return {};
  }

  private assertValidObjectPath(path: string): void {
    if (!DBUS_OBJECT_PATH_RE.test(path)) {
      throw new Error(`Invalid BlueZ D-Bus object path "${path}".`);
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, pending] of this.pendingRpcs) {
      this.pendingRpcs.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  private sendRpc(payload: Record<string, unknown>): Promise<unknown> {
    const child = this.child;
    if (!this.running || !child || child.exitCode !== null || !child.stdin || child.stdin.destroyed) {
      return Promise.reject(new Error("Persistent D-Bus GATT client is not running."));
    }
    const id = this.nextRpcId;
    this.nextRpcId += 1;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`Persistent D-Bus GATT RPC "${String(payload["cmd"])}" timed out.`));
      }, this.requestTimeoutMs);
      timer.unref?.();

      this.pendingRpcs.set(id, { resolve, reject, timer });
      try {
        child.stdin?.write(`${JSON.stringify({ ...payload, id })}\n`, (err) => {
          if (err) {
            const pending = this.pendingRpcs.get(id);
            if (pending) {
              this.pendingRpcs.delete(id);
              clearTimeout(pending.timer);
              pending.reject(err);
            }
          }
        });
      } catch (error) {
        this.pendingRpcs.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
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
