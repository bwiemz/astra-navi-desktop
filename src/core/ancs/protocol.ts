import type {
  AncsAttributeSpec,
  AncsEventIdValue,
  AncsNotificationAttributeIdValue,
  NotificationCategory,
} from "./types.ts";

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

export const AncsAppAttributeId = {
  DisplayName: 0,
} as const;

export const AncsActionId = {
  Positive: 0,
  Negative: 1,
} as const;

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

export const MAX_DATA_SOURCE_BUFFER_BYTES = 16 * 1024;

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
