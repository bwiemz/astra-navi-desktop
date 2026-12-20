import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { EncryptedStore } from "../encryptedStore.ts";
import { SealedDocument } from "../sealedFile.ts";
import { withoutSecrets } from "../secrets.ts";
import {
  BusError,
  DBUS_INTERFACE,
  DBUS_PATH,
  DBUS_SERVICE,
  openSessionBus,
  sessionBusAddress,
  unixSocketOf,
} from "../sessionBus.ts";

/** Sealed encrypted Wayland XDG Desktop Portal `restore_token` store (`dataDir/portal-tokens.enc`). */
export const PORTAL_TOKENS_SEALED_FILE = "portal-tokens.enc" as const;

const execFileAsync = promisify(execFile);

export const PORTAL_BUS_NAME = "org.freedesktop.portal.Desktop";
export const PORTAL_OBJECT_PATH = "/org/freedesktop/portal/desktop";
export const PORTAL_REQUEST_INTERFACE = "org.freedesktop.portal.Request";
export const PORTAL_SESSION_INTERFACE = "org.freedesktop.portal.Session";

export const PORTAL_INTERFACES = {
  ScreenCast: "org.freedesktop.portal.ScreenCast",
  GlobalShortcuts: "org.freedesktop.portal.GlobalShortcuts",
  RemoteDesktop: "org.freedesktop.portal.RemoteDesktop",
  InputCapture: "org.freedesktop.portal.InputCapture",
  Background: "org.freedesktop.portal.Background",
} as const;

export const IMPL_PORTAL_INTERFACES = {
  ScreenCast: "org.freedesktop.impl.portal.ScreenCast",
  GlobalShortcuts: "org.freedesktop.impl.portal.GlobalShortcuts",
  RemoteDesktop: "org.freedesktop.impl.portal.RemoteDesktop",
  InputCapture: "org.freedesktop.impl.portal.InputCapture",
  Background: "org.freedesktop.impl.portal.Background",
} as const;

export const SCREENCAST_SOURCE_TYPES = {
  MONITOR: 1,
  WINDOW: 2,
  VIRTUAL: 4,
} as const;

export const SCREENCAST_CURSOR_MODES = {
  HIDDEN: 1,
  EMBEDDED: 2,
  METADATA: 4,
} as const;

export const REMOTE_DESKTOP_DEVICE_TYPES = {
  KEYBOARD: 1,
  POINTER: 2,
  TOUCHSCREEN: 4,
} as const;

export type WaylandCompositor =
  | "gnome"
  | "hyprland"
  | "sway"
  | "kde"
  | "wlroots-other"
  | "unknown";

export type PortalInterfaceName = keyof typeof PORTAL_INTERFACES;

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

const defaultRunner: DbusCommandRunner = async (program, args, timeoutMs = 4_000) => {
  const { stdout } = await execFileAsync(program, args, {
    timeout: timeoutMs,
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
  });
  return stdout;
};

// ---------- Persistent D-Bus Wire Protocol for XDG Portals (a{sv}, v, structs, signals) ----------

const DBUS_LITTLE_ENDIAN = 0x6c; // 'l'
const DBUS_BIG_ENDIAN = 0x42; // 'B'

const DBUS_MSG_METHOD_CALL = 1;
const DBUS_MSG_METHOD_RETURN = 2;
const DBUS_MSG_ERROR = 3;
const DBUS_MSG_SIGNAL = 4;

const DBUS_FIELD_PATH = 1;
const DBUS_FIELD_INTERFACE = 2;
const DBUS_FIELD_MEMBER = 3;
const DBUS_FIELD_ERROR_NAME = 4;
const DBUS_FIELD_REPLY_SERIAL = 5;
const DBUS_FIELD_DESTINATION = 6;
const DBUS_FIELD_SENDER = 7;
const DBUS_FIELD_SIGNATURE = 8;

const DBUS_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const DBUS_MAX_AUTH_LINE = 512;
const DBUS_OBJECT_PATH_RE = /^\/(?:[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)*)?$/;
const DBUS_VARIANT_TAG = Symbol("astra.dbus.variant");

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

/** Constructs an explicitly typed D-Bus variant (`v`) for portal `a{sv}` option dictionaries. */
export function dbusVariant(signature: string, value: DbusValue): DbusVariant {
  return { [DBUS_VARIANT_TAG]: true, signature, value };
}

function isDbusVariant(value: unknown): value is DbusVariant {
  return (
    typeof value === "object" &&
    value !== null &&
    DBUS_VARIANT_TAG in value &&
    (value as DbusVariant)[DBUS_VARIANT_TAG] === true
  );
}

/** Splits a D-Bus signature string into its top-level complete type expressions. */
export function splitDbusCompleteTypes(signature: string): string[] {
  const types: string[] = [];
  let i = 0;
  while (i < signature.length) {
    const start = i;
    const ch = signature[i];
    if (ch === "a") {
      i += 1;
      if (i >= signature.length) throw new Error(`Incomplete array signature in "${signature}".`);
      const rest = splitDbusCompleteTypes(signature.slice(i));
      const elem = rest[0];
      if (!elem) throw new Error(`Missing array element type in "${signature}".`);
      i += elem.length;
      types.push(signature.slice(start, i));
      continue;
    }
    if (ch === "(" || ch === "{") {
      const close = ch === "(" ? ")" : "}";
      let depth = 0;
      while (i < signature.length) {
        if (signature[i] === ch) depth += 1;
        else if (signature[i] === close) {
          depth -= 1;
          if (depth === 0) {
            i += 1;
            break;
          }
        }
        i += 1;
      }
      if (depth !== 0) throw new Error(`Unclosed container in D-Bus signature "${signature}".`);
      types.push(signature.slice(start, i));
      continue;
    }
    if (ch && "ybnqiuxtdsogvh".includes(ch)) {
      i += 1;
      types.push(ch);
      continue;
    }
    throw new Error(`Unsupported D-Bus signature character "${ch ?? ""}" in "${signature}".`);
  }
  return types;
}

function dbusTypeAlignment(completeType: string): number {
  const first = completeType[0];
  switch (first) {
    case "y":
    case "g":
    case "v":
      return 1;
    case "n":
    case "q":
      return 2;
    case "b":
    case "i":
    case "u":
    case "h":
    case "s":
    case "o":
    case "a":
      return 4;
    case "x":
    case "t":
    case "d":
    case "(":
    case "{":
      return 8;
    default:
      throw new Error(`Unsupported D-Bus type alignment for "${completeType}".`);
  }
}

function inferDbusVariant(value: DbusValue): { signature: string; value: DbusValue } {
  if (isDbusVariant(value)) {
    return { signature: value.signature, value: value.value };
  }
  if (typeof value === "string") return { signature: "s", value };
  if (typeof value === "boolean") return { signature: "b", value };
  if (typeof value === "bigint") return { signature: value < 0n ? "x" : "t", value };
  if (typeof value === "number") {
    if (!Number.isInteger(value)) return { signature: "d", value };
    if (value >= 0 && value <= 0xffffffff) return { signature: "u", value };
    return { signature: "i", value };
  }
  if (Array.isArray(value)) {
    if (value.every((v) => typeof v === "string")) return { signature: "as", value };
    if (value.every((v) => typeof v === "number")) return { signature: "au", value };
    return { signature: "av", value };
  }
  if (typeof value === "object" && value !== null) {
    return { signature: "a{sv}", value };
  }
  throw new Error("Cannot infer D-Bus variant signature for unsupported value.");
}

class DbusWireWriter {
  private buf = Buffer.alloc(256);
  length = 0;

  private reserve(count: number): void {
    if (this.length + count <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + count) size *= 2;
    const next = Buffer.alloc(size);
    this.buf.copy(next, 0, 0, this.length);
    this.buf = next;
  }

  align(boundary: number): void {
    const pad = (boundary - (this.length % boundary)) % boundary;
    if (pad === 0) return;
    this.reserve(pad);
    this.buf.fill(0, this.length, this.length + pad);
    this.length += pad;
  }

  byte(value: number): void {
    this.reserve(1);
    this.buf[this.length++] = value & 0xff;
  }

  int16(value: number): void {
    this.align(2);
    this.reserve(2);
    this.buf.writeInt16LE(value, this.length);
    this.length += 2;
  }

  uint16(value: number): void {
    this.align(2);
    this.reserve(2);
    this.buf.writeUInt16LE(value & 0xffff, this.length);
    this.length += 2;
  }

  int32(value: number): void {
    this.align(4);
    this.reserve(4);
    this.buf.writeInt32LE(value | 0, this.length);
    this.length += 4;
  }

  uint32(value: number): void {
    this.align(4);
    this.reserve(4);
    this.buf.writeUInt32LE(value >>> 0, this.length);
    this.length += 4;
  }

  int64(value: bigint): void {
    this.align(8);
    this.reserve(8);
    this.buf.writeBigInt64LE(value, this.length);
    this.length += 8;
  }

  uint64(value: bigint): void {
    this.align(8);
    this.reserve(8);
    this.buf.writeBigUInt64LE(value, this.length);
    this.length += 8;
  }

  double(value: number): void {
    this.align(8);
    this.reserve(8);
    this.buf.writeDoubleLE(value, this.length);
    this.length += 8;
  }

  patchUint32(at: number, value: number): void {
    this.buf.writeUInt32LE(value >>> 0, at);
  }

  private rawNul(bytes: Buffer): void {
    this.reserve(bytes.length + 1);
    bytes.copy(this.buf, this.length);
    this.length += bytes.length;
    this.buf[this.length++] = 0;
  }

  string(value: string): void {
    if (value.includes("\0")) throw new Error("A D-Bus string cannot contain a NUL character.");
    const bytes = Buffer.from(value, "utf8");
    this.uint32(bytes.length);
    this.rawNul(bytes);
  }

  signature(value: string): void {
    const bytes = Buffer.from(value, "ascii");
    if (bytes.length > 255) throw new Error("A D-Bus signature cannot exceed 255 bytes.");
    this.byte(bytes.length);
    this.rawNul(bytes);
  }

  writeType(type: string, value: DbusValue): void {
    if (type === "s") {
      this.string(String(value));
      return;
    }
    if (type === "o") {
      const path = String(value);
      if (!DBUS_OBJECT_PATH_RE.test(path)) {
        throw new Error(`Invalid D-Bus object path: "${path}".`);
      }
      this.string(path);
      return;
    }
    if (type === "g") {
      this.signature(String(value));
      return;
    }
    if (type === "b") {
      if (typeof value !== "boolean") throw new Error("D-Bus boolean requires a boolean value.");
      this.uint32(value ? 1 : 0);
      return;
    }
    if (type === "y") {
      this.byte(Number(value));
      return;
    }
    if (type === "n") {
      this.int16(Number(value));
      return;
    }
    if (type === "q") {
      this.uint16(Number(value));
      return;
    }
    if (type === "i") {
      this.int32(Number(value));
      return;
    }
    if (type === "u" || type === "h") {
      this.uint32(Number(value));
      return;
    }
    if (type === "x") {
      this.int64(typeof value === "bigint" ? value : BigInt(Math.trunc(Number(value))));
      return;
    }
    if (type === "t") {
      this.uint64(typeof value === "bigint" ? value : BigInt(Math.trunc(Number(value))));
      return;
    }
    if (type === "d") {
      this.double(Number(value));
      return;
    }
    if (type === "v") {
      const inferred = inferDbusVariant(value);
      this.signature(inferred.signature);
      this.writeType(inferred.signature, inferred.value);
      return;
    }
    if (type.startsWith("a")) {
      const elemType = type.slice(1);
      this.align(4);
      const lenPos = this.length;
      this.uint32(0);
      this.align(dbusTypeAlignment(elemType));
      const bodyStart = this.length;

      if (elemType.startsWith("{") && elemType.endsWith("}")) {
        const pairTypes = splitDbusCompleteTypes(elemType.slice(1, -1));
        if (pairTypes.length !== 2 || !pairTypes[0] || !pairTypes[1]) {
          throw new Error(`Malformed D-Bus dict entry type "${elemType}".`);
        }
        const entries: [DbusValue, DbusValue][] = Array.isArray(value)
          ? (value as readonly [DbusValue, DbusValue][]).map(([k, v]) => [k, v])
          : Object.entries((value ?? {}) as DbusDict);
        for (const [k, v] of entries) {
          this.align(8);
          this.writeType(pairTypes[0], k);
          this.writeType(pairTypes[1], v);
        }
      } else {
        const items = Array.isArray(value) ? value : [];
        for (const item of items) {
          this.writeType(elemType, item as DbusValue);
        }
      }
      this.patchUint32(lenPos, this.length - bodyStart);
      return;
    }
    if (type.startsWith("(") && type.endsWith(")")) {
      const fields = splitDbusCompleteTypes(type.slice(1, -1));
      const tuple = Array.isArray(value) ? value : [];
      if (tuple.length !== fields.length) {
        throw new Error(
          `D-Bus struct "${type}" expected ${fields.length} elements, got ${tuple.length}.`,
        );
      }
      this.align(8);
      for (let i = 0; i < fields.length; i += 1) {
        const fieldType = fields[i];
        if (!fieldType) continue;
        this.writeType(fieldType, tuple[i] as DbusValue);
      }
      return;
    }
    throw new Error(`Unsupported D-Bus write type "${type}".`);
  }

  bytes(): Buffer {
    return this.buf.subarray(0, this.length);
  }
}

class DbusWireReader {
  pos: number;
  private readonly buf: Buffer;
  private readonly little: boolean;

  constructor(buf: Buffer, little: boolean, start: number) {
    this.buf = buf;
    this.little = little;
    this.pos = start;
  }

  private need(count: number): void {
    if (this.pos + count > this.buf.length) {
      throw new Error("D-Bus message truncated.");
    }
  }

  align(boundary: number): void {
    const pad = (boundary - (this.pos % boundary)) % boundary;
    this.need(pad);
    this.pos += pad;
  }

  byte(): number {
    this.need(1);
    return this.buf[this.pos++] ?? 0;
  }

  int16(): number {
    this.align(2);
    this.need(2);
    const val = this.little ? this.buf.readInt16LE(this.pos) : this.buf.readInt16BE(this.pos);
    this.pos += 2;
    return val;
  }

  uint16(): number {
    this.align(2);
    this.need(2);
    const val = this.little ? this.buf.readUInt16LE(this.pos) : this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return val;
  }

  int32(): number {
    this.align(4);
    this.need(4);
    const val = this.little ? this.buf.readInt32LE(this.pos) : this.buf.readInt32BE(this.pos);
    this.pos += 4;
    return val;
  }

  uint32(): number {
    this.align(4);
    this.need(4);
    const val = this.little ? this.buf.readUInt32LE(this.pos) : this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return val;
  }

  int64(): bigint {
    this.align(8);
    this.need(8);
    const val = this.little ? this.buf.readBigInt64LE(this.pos) : this.buf.readBigInt64BE(this.pos);
    this.pos += 8;
    return val;
  }

  uint64(): bigint {
    this.align(8);
    this.need(8);
    const val = this.little
      ? this.buf.readBigUInt64LE(this.pos)
      : this.buf.readBigUInt64BE(this.pos);
    this.pos += 8;
    return val;
  }

  double(): number {
    this.align(8);
    this.need(8);
    const val = this.little ? this.buf.readDoubleLE(this.pos) : this.buf.readDoubleBE(this.pos);
    this.pos += 8;
    return val;
  }

  private readNulText(len: number, encoding: "utf8" | "ascii"): string {
    this.need(len + 1);
    if (this.buf[this.pos + len] !== 0) {
      throw new Error("D-Bus string missing NUL terminator.");
    }
    const text = this.buf.toString(encoding, this.pos, this.pos + len);
    this.pos += len + 1;
    return text;
  }

  string(): string {
    return this.readNulText(this.uint32(), "utf8");
  }

  signature(): string {
    return this.readNulText(this.byte(), "ascii");
  }

  readType(type: string): DbusValue {
    if (type === "s" || type === "o") return this.string();
    if (type === "g") return this.signature();
    if (type === "b") return this.uint32() !== 0;
    if (type === "y") return this.byte();
    if (type === "n") return this.int16();
    if (type === "q") return this.uint16();
    if (type === "i") return this.int32();
    if (type === "u" || type === "h") return this.uint32();
    if (type === "x") return this.int64();
    if (type === "t") return this.uint64();
    if (type === "d") return this.double();
    if (type === "v") {
      const innerSig = this.signature();
      return this.readType(innerSig);
    }
    if (type.startsWith("a")) {
      const elemType = type.slice(1);
      const byteLen = this.uint32();
      this.align(dbusTypeAlignment(elemType));
      const end = this.pos + byteLen;
      if (end > this.buf.length) throw new Error("D-Bus array exceeds message length.");

      if (elemType.startsWith("{") && elemType.endsWith("}")) {
        const pairTypes = splitDbusCompleteTypes(elemType.slice(1, -1));
        if (pairTypes.length !== 2 || !pairTypes[0] || !pairTypes[1]) {
          throw new Error(`Malformed D-Bus dict entry "${elemType}".`);
        }
        const dict: Record<string, DbusValue> = {};
        while (this.pos < end) {
          this.align(8);
          const k = this.readType(pairTypes[0]);
          const v = this.readType(pairTypes[1]);
          dict[String(k)] = v;
        }
        return dict;
      }

      const items: DbusValue[] = [];
      while (this.pos < end) {
        items.push(this.readType(elemType));
      }
      return items;
    }
    if (type.startsWith("(") && type.endsWith(")")) {
      const fields = splitDbusCompleteTypes(type.slice(1, -1));
      this.align(8);
      const tuple: DbusValue[] = [];
      for (const fieldType of fields) {
        tuple.push(this.readType(fieldType));
      }
      return tuple;
    }
    throw new Error(`Unsupported D-Bus read type "${type}".`);
  }
}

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

const align8 = (n: number): number => n + ((8 - (n % 8)) % 8);

/** Computes total wire byte length of a D-Bus message once the first 16 header bytes exist. */
export function portalDbusMessageLength(head: Buffer): number | null {
  if (head.length < 16) return null;
  const endian = head[0];
  if (endian !== DBUS_LITTLE_ENDIAN && endian !== DBUS_BIG_ENDIAN) {
    throw new Error("Invalid D-Bus message endian marker.");
  }
  const little = endian === DBUS_LITTLE_ENDIAN;
  const bodyLength = little ? head.readUInt32LE(4) : head.readUInt32BE(4);
  const fieldsLength = little ? head.readUInt32LE(12) : head.readUInt32BE(12);
  return align8(16 + fieldsLength) + bodyLength;
}

/** Encodes a full D-Bus message supporting portal container types (`a{sv}`, `as`, `a(sa{sv})`, `v`). */
export function encodePortalDbusMessage(message: PortalOutgoingDbusMessage): Buffer {
  const signature = message.signature ?? "";
  const values = message.body ?? [];
  const completeTypes = signature ? splitDbusCompleteTypes(signature) : [];
  if (completeTypes.length !== values.length) {
    throw new Error(
      `D-Bus signature "${signature}" expects ${completeTypes.length} argument(s), got ${values.length}.`,
    );
  }

  const bodyWriter = new DbusWireWriter();
  for (let i = 0; i < completeTypes.length; i += 1) {
    const t = completeTypes[i];
    if (t) bodyWriter.writeType(t, values[i] as DbusValue);
  }

  const head = new DbusWireWriter();
  head.byte(DBUS_LITTLE_ENDIAN);
  head.byte(message.type);
  head.byte(message.flags ?? 0);
  head.byte(1);
  head.uint32(bodyWriter.length);
  head.uint32(message.serial);
  const fieldsLenPos = head.length;
  head.uint32(0);
  head.align(8);
  const fieldsStart = head.length;

  const writeField = (code: number, type: string, val: DbusValue | undefined): void => {
    if (val === undefined) return;
    head.align(8);
    head.byte(code);
    head.signature(type);
    head.writeType(type, val);
  };
  writeField(DBUS_FIELD_PATH, "o", message.path);
  writeField(DBUS_FIELD_INTERFACE, "s", message.interface);
  writeField(DBUS_FIELD_MEMBER, "s", message.member);
  writeField(DBUS_FIELD_ERROR_NAME, "s", message.errorName);
  writeField(DBUS_FIELD_REPLY_SERIAL, "u", message.replySerial);
  writeField(DBUS_FIELD_DESTINATION, "s", message.destination);
  if (signature) writeField(DBUS_FIELD_SIGNATURE, "g", signature);

  head.patchUint32(fieldsLenPos, head.length - fieldsStart);
  head.align(8);
  return Buffer.concat([head.bytes(), bodyWriter.bytes()]);
}

/** Decodes a full D-Bus message (method call, return, error, or signal) including `a{sv}` variants. */
export function decodePortalDbusMessage(buf: Buffer): PortalDbusMessage {
  const total = portalDbusMessageLength(buf);
  if (total === null || total > buf.length) {
    throw new Error("Incomplete D-Bus message buffer.");
  }
  const little = buf[0] === DBUS_LITTLE_ENDIAN;
  if (buf[3] !== 1) throw new Error("Unsupported D-Bus wire protocol version.");
  const reader = new DbusWireReader(buf.subarray(0, total), little, 12);
  const fieldsEnd = 16 + reader.uint32();
  const msg: PortalDbusMessage = {
    type: buf[1] ?? 0,
    flags: buf[2] ?? 0,
    serial: little ? buf.readUInt32LE(8) : buf.readUInt32BE(8),
    signature: "",
    body: [],
  };

  while (reader.pos < fieldsEnd) {
    reader.align(8);
    const code = reader.byte();
    const fieldSig = reader.signature();
    const val = reader.readType(fieldSig);
    if (code === DBUS_FIELD_PATH) msg.path = String(val);
    else if (code === DBUS_FIELD_INTERFACE) msg.interface = String(val);
    else if (code === DBUS_FIELD_MEMBER) msg.member = String(val);
    else if (code === DBUS_FIELD_ERROR_NAME) msg.errorName = String(val);
    else if (code === DBUS_FIELD_REPLY_SERIAL) msg.replySerial = Number(val);
    else if (code === DBUS_FIELD_DESTINATION) msg.destination = String(val);
    else if (code === DBUS_FIELD_SENDER) msg.sender = String(val);
    else if (code === DBUS_FIELD_SIGNATURE) msg.signature = String(val);
  }
  reader.pos = align8(fieldsEnd);

  const completeTypes = msg.signature ? splitDbusCompleteTypes(msg.signature) : [];
  for (const t of completeTypes) {
    msg.body.push(reader.readType(t));
  }
  return msg;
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

/** Deterministic `org.freedesktop.portal.Request` object path from unique D-Bus name + `handle_token`. */
export function predictPortalRequestPath(uniqueName: string, handleToken: string): string {
  const senderToken = uniqueName.replace(/^:/, "").replace(/\./g, "_");
  return `/org/freedesktop/portal/desktop/request/${senderToken}/${handleToken}`;
}

/** Lightweight session-bus reachability probe backed by `openSessionBus()` from `src/core/sessionBus.ts`. */
export async function probePortalBusReachable(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 2_000,
): Promise<{ reachable: boolean; uniqueName: string | null }> {
  try {
    const bus = await openSessionBus(env, timeoutMs);
    const uniqueName = bus.uniqueName;
    bus.close();
    return { reachable: true, uniqueName };
  } catch {
    return { reachable: false, uniqueName: null };
  }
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

interface PendingPortalCall {
  resolve: (body: DbusValue[]) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent D-Bus session client tailored for `xdg-desktop-portal` lifecycles:
 * keeps ONE authenticated Unix-socket connection alive for the duration of active
 * ScreenCast / GlobalShortcuts / RemoteDesktop sessions so the portal never destroys
 * sessions prematurely, and guarantees `AddMatch` signal subscription BEFORE issuing
 * any `CreateSession`/`SelectSources`/`BindShortcuts`/`Start`/`RequestBackground` call.
 */
export class PortalDbusConnection implements PortalDbusClient {
  private readonly socket: Socket;
  private readonly pending = new Map<number, PendingPortalCall>();
  private readonly signalListeners = new Set<(signal: PortalSignalEvent) => void>();
  private readonly closeListeners = new Set<() => void>();
  private incoming: Buffer = Buffer.alloc(0);
  private serial = 0;
  private closed = false;
  private name = "";

  private constructor(socket: Socket) {
    this.socket = socket;
  }

  static async open(address: string, timeoutMs = 3_000): Promise<PortalDbusConnection> {
    const socketPath = unixSocketOf(address);
    if (socketPath === null) {
      throw new Error("The D-Bus session bus is not on a local Unix socket.");
    }
    const uid = process.getuid?.();
    if (uid === undefined) {
      throw new Error("The D-Bus session bus requires a POSIX user ID.");
    }
    const socket = createConnection({ path: socketPath });
    const conn = new PortalDbusConnection(socket);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        conn.signIn(uid),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Timed out signing in to the D-Bus session bus.")),
            timeoutMs,
          );
        }),
      ]);
      const [unique] = await conn.call(DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE, "Hello", "", [], {
        timeoutMs,
      });
      if (typeof unique !== "string" || !unique.startsWith(":")) {
        throw new Error("D-Bus Hello did not return a unique connection name.");
      }
      conn.name = unique;
      conn.syncSocketRef();
      return conn;
    } catch (error) {
      conn.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  static openFromEnv(
    env: NodeJS.ProcessEnv = process.env,
    timeoutMs = 3_000,
  ): Promise<PortalDbusConnection> {
    const address = sessionBusAddress(env);
    if (address === null) {
      return Promise.reject(new Error("No D-Bus session bus address is configured."));
    }
    return PortalDbusConnection.open(address, timeoutMs);
  }

  get uniqueName(): string {
    return this.name;
  }

  get isOpen(): boolean {
    return !this.closed;
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  private syncSocketRef(): void {
    if (this.closed) return;
    if (this.pending.size > 0 || this.signalListeners.size > 0) {
      this.socket.ref();
    } else {
      this.socket.unref();
    }
  }

  private signIn(uid: number): Promise<void> {
    return new Promise((resolve, reject) => {
      let line = "";
      const fail = (error: Error): void => {
        this.socket.off("data", onData);
        reject(error);
      };
      const onData = (chunk: Buffer): void => {
        line += chunk.toString("latin1");
        const end = line.indexOf("\r\n");
        if (end === -1) {
          if (line.length > DBUS_MAX_AUTH_LINE) {
            fail(new Error("D-Bus EXTERNAL auth line exceeded limit."));
          }
          return;
        }
        this.socket.off("data", onData);
        if (!line.startsWith("OK ")) {
          reject(new Error("D-Bus session bus refused EXTERNAL authentication."));
          return;
        }
        this.incoming = Buffer.from(line.slice(end + 2), "latin1");
        this.socket.on("data", (data: Buffer) => this.receive(data));
        this.socket.write("BEGIN\r\n");
        resolve();
      };
      this.socket.on("data", onData);
      this.socket.once("error", fail);
      this.socket.on("error", (error) => this.shut(error));
      this.socket.on("close", () => this.shut(new Error("D-Bus session bus connection closed.")));
      this.socket.once("connect", () => {
        const uidHex = Buffer.from(String(uid), "ascii").toString("hex");
        this.socket.write(
          Buffer.concat([Buffer.from([0]), Buffer.from(`AUTH EXTERNAL ${uidHex}\r\n`)]),
        );
      });
    });
  }

  private receive(data: Buffer): void {
    this.incoming = this.incoming.length > 0 ? Buffer.concat([this.incoming, data]) : data;
    try {
      for (;;) {
        const len = portalDbusMessageLength(this.incoming);
        if (len === null) return;
        if (len > DBUS_MAX_MESSAGE_BYTES) throw new Error("Incoming D-Bus message exceeded limit.");
        if (this.incoming.length < len) return;
        const raw = this.incoming.subarray(0, len);
        this.incoming = this.incoming.subarray(len);
        this.dispatch(decodePortalDbusMessage(raw));
      }
    } catch (error) {
      this.close(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private dispatch(message: PortalDbusMessage): void {
    if (message.type === DBUS_MSG_METHOD_RETURN || message.type === DBUS_MSG_ERROR) {
      const waiter =
        message.replySerial === undefined ? undefined : this.pending.get(message.replySerial);
      if (!waiter || message.replySerial === undefined) return;
      this.pending.delete(message.replySerial);
      clearTimeout(waiter.timer);
      this.syncSocketRef();
      if (message.type === DBUS_MSG_METHOD_RETURN) {
        waiter.resolve(message.body);
      } else {
        waiter.reject(
          new BusError(
            message.errorName ?? "org.freedesktop.DBus.Error.Failed",
            String(message.body[0] ?? ""),
          ),
        );
      }
      return;
    }

    if (message.type === DBUS_MSG_SIGNAL && message.path && message.interface && message.member) {
      const event: PortalSignalEvent = {
        sender: message.sender,
        path: message.path,
        interface: message.interface,
        member: message.member,
        body: message.body,
      };
      for (const listener of [...this.signalListeners]) {
        try {
          listener(event);
        } catch {
          // Isolate subscriber errors from the shared D-Bus dispatch loop.
        }
      }
    }
  }

  private nextSerial(): number {
    this.serial = this.serial >= 0xffffffff ? 1 : this.serial + 1;
    return this.serial;
  }

  call(
    destination: string,
    path: string,
    iface: string,
    member: string,
    signature = "",
    body: readonly DbusValue[] = [],
    options: { timeoutMs?: number } = {},
  ): Promise<DbusValue[]> {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error("D-Bus session bus connection is closed."));
        return;
      }
      const serial = this.nextSerial();
      let bytes: Buffer;
      try {
        bytes = encodePortalDbusMessage({
          type: DBUS_MSG_METHOD_CALL,
          flags: 0,
          serial,
          path,
          interface: iface,
          member,
          destination,
          signature,
          body,
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(serial);
        this.syncSocketRef();
        reject(new Error(`Timed out waiting for D-Bus ${iface}.${member} reply.`));
      }, options.timeoutMs ?? 5_000);
      this.pending.set(serial, { resolve, reject, timer });
      this.syncSocketRef();
      this.socket.write(bytes);
    });
  }

  async addMatch(rule: string, timeoutMs = 3_000): Promise<void> {
    await this.call(DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE, "AddMatch", "s", [rule], {
      timeoutMs,
    });
  }

  async removeMatch(rule: string): Promise<void> {
    if (this.closed) return;
    await this.call(DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE, "RemoveMatch", "s", [rule], {
      timeoutMs: 2_000,
    }).catch(() => undefined);
  }

  onSignal(listener: (signal: PortalSignalEvent) => void): () => void {
    this.signalListeners.add(listener);
    this.syncSocketRef();
    return () => {
      this.signalListeners.delete(listener);
      this.syncSocketRef();
    };
  }

  /**
   * Race-free freedesktop.org portal request/response invocation:
   * 1. Subscribes (`AddMatch` + listener) to `org.freedesktop.portal.Request::Response`
   *    at the predicted request path BEFORE issuing the portal method call.
   * 2. Calls the portal method and awaits the matching `Response(u, a{sv})` signal.
   * 3. Removes the signal match cleanly in `finally`.
   */
  async callPortalRequest(options: {
    iface: string;
    member: string;
    signature: string;
    body: readonly DbusValue[];
    handleToken: string;
    timeoutMs?: number;
  }): Promise<PortalRequestResponse> {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const predictedPath = predictPortalRequestPath(this.uniqueName, options.handleToken);
    const watchedPaths = new Set<string>([predictedPath]);
    const activeRules: string[] = [];

    const makeMatchRule = (reqPath: string): string =>
      `type='signal',interface='${PORTAL_REQUEST_INTERFACE}',member='Response',path='${reqPath}'`;

    let settled = false;
    let resolveResponse!: (res: PortalRequestResponse) => void;
    let rejectResponse!: (err: Error) => void;
    const responsePromise = new Promise<PortalRequestResponse>((resolve, reject) => {
      resolveResponse = resolve;
      rejectResponse = reject;
    });

    const offSignal = this.onSignal((sig) => {
      if (settled) return;
      if (
        sig.interface !== PORTAL_REQUEST_INTERFACE ||
        sig.member !== "Response" ||
        !watchedPaths.has(sig.path)
      ) {
        return;
      }
      settled = true;
      const responseCode = typeof sig.body[0] === "number" ? sig.body[0] : 2;
      const rawResults = sig.body[1];
      const results: DbusDict =
        typeof rawResults === "object" && rawResults !== null && !Array.isArray(rawResults)
          ? (rawResults as DbusDict)
          : {};
      resolveResponse({
        requestPath: sig.path,
        responseCode,
        results,
      });
    });

    const offClose = this.onClose(() => {
      if (settled) return;
      settled = true;
      rejectResponse(new Error("D-Bus session bus closed while waiting for portal Response."));
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectResponse(
        new Error(`Timed out waiting for portal Response to ${options.iface}.${options.member}.`),
      );
    }, timeoutMs);

    try {
      // Subscribe BEFORE issuing the portal method call so fast signals are never missed!
      const predictedRule = makeMatchRule(predictedPath);
      await this.addMatch(predictedRule, Math.min(timeoutMs, 4_000));
      activeRules.push(predictedRule);

      const reply = await this.call(
        PORTAL_BUS_NAME,
        PORTAL_OBJECT_PATH,
        options.iface,
        options.member,
        options.signature,
        options.body,
        { timeoutMs: Math.min(timeoutMs, 8_000) },
      );

      const actualPath = typeof reply[0] === "string" ? reply[0] : predictedPath;
      if (!watchedPaths.has(actualPath)) {
        watchedPaths.add(actualPath);
        const actualRule = makeMatchRule(actualPath);
        await this.addMatch(actualRule, Math.min(timeoutMs, 4_000));
        activeRules.push(actualRule);
      }

      return await responsePromise;
    } finally {
      clearTimeout(timer);
      offSignal();
      offClose();
      for (const rule of activeRules) {
        await this.removeMatch(rule);
      }
    }
  }

  private shut(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
    this.signalListeners.clear();
    for (const listener of [...this.closeListeners]) {
      try {
        listener();
      } catch {
        // Ignore close listener errors.
      }
    }
    this.closeListeners.clear();
  }

  close(error: Error = new Error("D-Bus session bus connection closed.")): void {
    this.shut(error);
    this.socket.destroy();
  }
}

// ---------- Environment & Output Parsers ----------

/** Classifies the active Linux desktop session and Wayland compositor from environment variables. */
export function detectWaylandCompositor(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): {
  compositor: WaylandCompositor;
  desktop: string;
  sessionType: string;
  isWayland: boolean;
  isFlatpak: boolean;
} {
  const desktop =
    (env["XDG_CURRENT_DESKTOP"] ?? env["DESKTOP_SESSION"] ?? "unknown").trim() || "unknown";
  const rawSession = (env["XDG_SESSION_TYPE"] ?? "").trim().toLowerCase();
  const isWayland =
    rawSession === "wayland" ||
    Boolean(env["WAYLAND_DISPLAY"]) ||
    Boolean(env["HYPRLAND_INSTANCE_SIGNATURE"]) ||
    Boolean(env["SWAYSOCK"]);
  const sessionType = rawSession || (isWayland ? "wayland" : "unknown");
  const isFlatpak = Boolean(env["FLATPAK_ID"]) || exists("/.flatpak-info");

  const upper = desktop.toUpperCase();
  let compositor: WaylandCompositor = "unknown";
  if (upper.includes("HYPRLAND") || Boolean(env["HYPRLAND_INSTANCE_SIGNATURE"])) {
    compositor = "hyprland";
  } else if (upper.includes("SWAY") || Boolean(env["SWAYSOCK"])) {
    compositor = "sway";
  } else if (upper.includes("GNOME") || upper.includes("UBUNTU")) {
    compositor = "gnome";
  } else if (upper.includes("KDE") || upper.includes("PLASMA")) {
    compositor = "kde";
  } else if (/RIVER|WAYFIRE|NIRI|WLROOTS|LABWC/.test(upper)) {
    compositor = "wlroots-other";
  }

  return { compositor, desktop, sessionType, isWayland, isFlatpak };
}

/** Extracts declared D-Bus interface names from Introspectable XML output (`dbus-send` or `busctl`). */
export function parseDbusIntrospectInterfaces(output: string): Set<string> {
  const found = new Set<string>();
  const xmlMatches = output.matchAll(/<interface\s+name="([^"]+)"/g);
  for (const m of xmlMatches) {
    if (m[1]) found.add(m[1]);
  }
  const busctlMatches = output.matchAll(/^([a-zA-Z0-9_.]+)\s+interface\b/gm);
  for (const m of busctlMatches) {
    if (m[1]) found.add(m[1]);
  }
  return found;
}

/** Parses an unsigned 32-bit integer property reply from `busctl get-property` (`u 4`) or `dbus-send` (`uint32 4`). */
export function parseDbusUint32Reply(output: string): number | null {
  const busctlMatch = /^\s*u\s+(\d+)\s*$/m.exec(output);
  if (busctlMatch?.[1]) {
    const val = Number(busctlMatch[1]);
    return Number.isInteger(val) && val >= 0 ? val : null;
  }
  const dbusSendMatch = /\buint32\s+(\d+)\b/.exec(output);
  if (dbusSendMatch?.[1]) {
    const val = Number(dbusSendMatch[1]);
    return Number.isInteger(val) && val >= 0 ? val : null;
  }
  return null;
}

/** Parses a D-Bus object path reply from `busctl call` (`o "/org/..."`) or `dbus-send` (`object path "/org/..."`). */
export function parseDbusObjectPathReply(output: string): string | null {
  const busctlMatch = /\bo\s+"(\/[^"]+)"/.exec(output);
  if (busctlMatch?.[1]) return busctlMatch[1];
  const dbusSendMatch = /object path\s+"(\/[^"]+)"/.exec(output);
  if (dbusSendMatch?.[1]) return dbusSendMatch[1];
  return null;
}

/** Parses running `org.freedesktop.impl.portal.desktop.*` backend names from `ListNames` output. */
export function parsePortalBackendNames(output: string): string[] {
  const matches = output.matchAll(/org\.freedesktop\.impl\.portal\.desktop\.[a-zA-Z0-9_-]+/g);
  const unique = new Set<string>();
  for (const m of matches) {
    unique.add(m[0]);
  }
  return [...unique].sort();
}

/** Extracts a validated non-negative integer PipeWire node ID from ScreenCast portal / `pw-dump` output. */
export function parsePipeWireNodeId(output: string): number | null {
  const jsonMatch = /"node_id"\s*:\s*(\d+)/.exec(output);
  if (jsonMatch?.[1] && /^\d+$/.test(jsonMatch[1])) {
    return Number(jsonMatch[1]);
  }
  const busctlMatch = /\bu\s+(\d+)\b/.exec(output);
  if (busctlMatch?.[1] && /^\d+$/.test(busctlMatch[1])) {
    const n = Number(busctlMatch[1]);
    if (n > 0) return n;
  }
  const uintMatch = /\buint32\s+(\d+)\b/.exec(output);
  if (uintMatch?.[1] && /^\d+$/.test(uintMatch[1])) {
    const n = Number(uintMatch[1]);
    if (n > 0) return n;
  }
  return null;
}

function extractStreamNodeIds(results: DbusDict): number[] {
  const raw = results["streams"];
  if (!Array.isArray(raw)) return [];
  const ids: number[] = [];
  for (const entry of raw) {
    if (Array.isArray(entry) && typeof entry[0] === "number" && Number.isInteger(entry[0]) && entry[0] > 0) {
      ids.push(entry[0]);
    }
  }
  return ids;
}

// ---------- Persistent Bus & Legacy Runner Probe Primitives ----------

interface IntrospectDetails {
  interfaces: Set<string>;
  rawText: string;
}

function hasConnectToEisInIntrospection(rawText: string): boolean {
  return /\bConnectToEIS\b/.test(rawText);
}

async function busIntrospectWithRaw(
  bus: PortalDbusClient,
  busName: string,
  objectPath: string,
): Promise<IntrospectDetails | null> {
  try {
    const [xml] = await bus.call(
      busName,
      objectPath,
      "org.freedesktop.DBus.Introspectable",
      "Introspect",
      "",
      [],
      { timeoutMs: 3_000 },
    );
    if (typeof xml !== "string") return null;
    const parsed = parseDbusIntrospectInterfaces(xml);
    return parsed.size > 0 ? { interfaces: parsed, rawText: xml } : null;
  } catch {
    return null;
  }
}

async function runnerIntrospectWithRaw(
  runner: DbusCommandRunner,
  busName: string,
  objectPath: string,
): Promise<IntrospectDetails | null> {
  try {
    const out = await runner("busctl", ["--user", "introspect", busName, objectPath], 3_000);
    const parsed = parseDbusIntrospectInterfaces(out);
    if (parsed.size > 0) return { interfaces: parsed, rawText: out };
  } catch {
    // Fall back to dbus-send when busctl is unavailable (e.g. minimal containers / non-systemd).
  }
  try {
    const out = await runner(
      "dbus-send",
      [
        "--session",
        "--print-reply",
        `--dest=${busName}`,
        objectPath,
        "org.freedesktop.DBus.Introspectable.Introspect",
      ],
      3_000,
    );
    const parsed = parseDbusIntrospectInterfaces(out);
    return parsed.size > 0 ? { interfaces: parsed, rawText: out } : null;
  } catch {
    return null;
  }
}

async function busGetUint32Property(
  bus: PortalDbusClient,
  busName: string,
  objectPath: string,
  iface: string,
  property: string,
): Promise<number | null> {
  try {
    const [val] = await bus.call(
      busName,
      objectPath,
      "org.freedesktop.DBus.Properties",
      "Get",
      "ss",
      [iface, property],
      { timeoutMs: 3_000 },
    );
    return typeof val === "number" && Number.isInteger(val) && val >= 0 ? val : null;
  } catch {
    return null;
  }
}

async function busListPortalBackends(bus: PortalDbusClient): Promise<string[]> {
  try {
    const [names] = await bus.call(DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE, "ListNames", "", [], {
      timeoutMs: 3_000,
    });
    if (!Array.isArray(names)) return [];
    return names
      .filter(
        (name): name is string =>
          typeof name === "string" && name.startsWith("org.freedesktop.impl.portal.desktop."),
      )
      .sort();
  } catch {
    return [];
  }
}

async function runnerGetUint32Property(
  runner: DbusCommandRunner,
  busName: string,
  objectPath: string,
  iface: string,
  property: string,
): Promise<number | null> {
  try {
    const out = await runner(
      "busctl",
      ["--user", "get-property", busName, objectPath, iface, property],
      3_000,
    );
    const val = parseDbusUint32Reply(out);
    if (val !== null) return val;
  } catch {
    // Fall back to dbus-send.
  }
  try {
    const out = await runner(
      "dbus-send",
      [
        "--session",
        "--print-reply",
        `--dest=${busName}`,
        objectPath,
        "org.freedesktop.DBus.Properties.Get",
        `string:${iface}`,
        `string:${property}`,
      ],
      3_000,
    );
    return parseDbusUint32Reply(out);
  } catch {
    return null;
  }
}

async function runnerListPortalBackends(runner: DbusCommandRunner): Promise<string[]> {
  try {
    const out = await runner(
      "busctl",
      [
        "--user",
        "call",
        "org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus",
        "ListNames",
      ],
      3_000,
    );
    return parsePortalBackendNames(out);
  } catch {
    // Fall back to dbus-send.
  }
  try {
    const out = await runner(
      "dbus-send",
      [
        "--session",
        "--print-reply",
        "--dest=org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus.ListNames",
      ],
      3_000,
    );
    return parsePortalBackendNames(out);
  } catch {
    return [];
  }
}

function backendSupportsRemoteDesktopHint(
  compositor: WaylandCompositor,
  backends: readonly string[],
  backendImplInterfaces: Map<string, Set<string>>,
): { supported: boolean | null; detail: string } {
  if (backendImplInterfaces.size > 0) {
    for (const [name, ifaces] of backendImplInterfaces.entries()) {
      if (ifaces.has(IMPL_PORTAL_INTERFACES.RemoteDesktop)) {
        return { supported: true, detail: `Backed by ${name}.` };
      }
    }
    const names = [...backendImplInterfaces.keys()].join(", ");
    return {
      supported: false,
      detail: `Active portal backend(s) (${names}) do not implement ${IMPL_PORTAL_INTERFACES.RemoteDesktop}.`,
    };
  }

  const hasGnomeOrKdeBackend = backends.some(
    (b) => b.endsWith(".gnome") || b.endsWith(".kde"),
  );
  if (hasGnomeOrKdeBackend) {
    return { supported: true, detail: "GNOME/KDE portal backend detected." };
  }
  const onlyHyprOrWlr =
    backends.length > 0 &&
    backends.every(
      (b) => b.endsWith(".hyprland") || b.endsWith(".wlr") || b.endsWith(".gtk"),
    );
  if (compositor === "hyprland" || (onlyHyprOrWlr && backends.some((b) => b.endsWith(".hyprland")))) {
    return {
      supported: false,
      detail:
        "xdg-desktop-portal-hyprland does not implement org.freedesktop.portal.RemoteDesktop.",
    };
  }
  if (
    compositor === "sway" ||
    compositor === "wlroots-other" ||
    (onlyHyprOrWlr && backends.some((b) => b.endsWith(".wlr")))
  ) {
    return {
      supported: false,
      detail:
        "xdg-desktop-portal-wlr (Sway/wlroots) does not implement org.freedesktop.portal.RemoteDesktop.",
    };
  }
  return { supported: null, detail: "" };
}

function backendSupportsGlobalShortcutsHint(
  compositor: WaylandCompositor,
  backends: readonly string[],
  backendImplInterfaces: Map<string, Set<string>>,
): { supported: boolean | null; detail: string } {
  if (backendImplInterfaces.size > 0) {
    for (const [name, ifaces] of backendImplInterfaces.entries()) {
      if (ifaces.has(IMPL_PORTAL_INTERFACES.GlobalShortcuts)) {
        return { supported: true, detail: `Backed by ${name}.` };
      }
    }
    const names = [...backendImplInterfaces.keys()].join(", ");
    return {
      supported: false,
      detail: `Active portal backend(s) (${names}) do not implement ${IMPL_PORTAL_INTERFACES.GlobalShortcuts}.`,
    };
  }
  if (
    compositor === "sway" &&
    backends.length > 0 &&
    backends.every((b) => b.endsWith(".wlr") || b.endsWith(".gtk"))
  ) {
    return {
      supported: false,
      detail:
        "xdg-desktop-portal-wlr (Sway) does not implement org.freedesktop.portal.GlobalShortcuts.",
    };
  }
  return { supported: null, detail: "" };
}

function unavailableCapability(
  name: PortalInterfaceName,
  reason: string,
  fallbackHint: string | null,
): PortalInterfaceCapability {
  return {
    name,
    dbusInterface: PORTAL_INTERFACES[name],
    available: false,
    version: null,
    reason,
    fallbackHint,
  };
}

/**
 * Probes Linux `xdg-desktop-portal` capabilities (`ScreenCast`, `GlobalShortcuts`,
 * `RemoteDesktop`, `Background`) on the user D-Bus session across GNOME, Hyprland, Sway, and KDE.
 * Prefers a persistent native D-Bus session connection when available, falling back cleanly to
 * the injectable command runner when a test supplies one without a D-Bus socket.
 */
export async function probeXdgDesktopPortal(options?: {
  env?: NodeJS.ProcessEnv;
  runner?: DbusCommandRunner;
  exists?: (path: string) => boolean;
  portalBus?: PortalDbusClient;
  openPortalBus?: () => Promise<PortalDbusClient>;
}): Promise<XdgPortalCapabilities> {
  const env = options?.env ?? process.env;
  const session = detectWaylandCompositor(env, options?.exists);

  let bus: PortalDbusClient | null = options?.portalBus ?? null;
  let ownsBus = false;
  if (!bus && options?.openPortalBus) {
    try {
      bus = await options.openPortalBus();
      ownsBus = true;
    } catch {
      bus = null;
    }
  } else if (!bus && !options?.runner && sessionBusAddress(env) !== null) {
    try {
      bus = await PortalDbusConnection.openFromEnv(env, 2_500);
      ownsBus = true;
    } catch {
      bus = null;
    }
  }

  const runner = options?.runner ?? defaultRunner;

  try {
    const introspectWithRaw = (busName: string, path: string): Promise<IntrospectDetails | null> =>
      bus ? busIntrospectWithRaw(bus, busName, path) : runnerIntrospectWithRaw(runner, busName, path);
    const getUint32 = (
      busName: string,
      path: string,
      iface: string,
      prop: string,
    ): Promise<number | null> =>
      bus
        ? busGetUint32Property(bus, busName, path, iface, prop)
        : runnerGetUint32Property(runner, busName, path, iface, prop);
    const listBackends = (): Promise<string[]> =>
      bus ? busListPortalBackends(bus) : runnerListPortalBackends(runner);

    const [frontendDetails, detectedBackends] = await Promise.all([
      introspectWithRaw(PORTAL_BUS_NAME, PORTAL_OBJECT_PATH),
      listBackends(),
    ]);
    const frontendInterfaces = frontendDetails?.interfaces ?? null;
    const frontendRawXml = frontendDetails?.rawText ?? "";

    if (!frontendInterfaces) {
      const reason =
        "xdg-desktop-portal daemon (org.freedesktop.portal.Desktop) is not reachable on the user session bus.";
      return {
        portalDaemonAvailable: false,
        ...session,
        detectedBackends,
        screenCast: unavailableCapability(
          "ScreenCast",
          reason,
          session.isWayland
            ? "Install and start xdg-desktop-portal plus your compositor backend (gnome/hyprland/wlr/kde), or use grim/spectacle."
            : "Use standard X11 screen capture fallback.",
        ),
        globalShortcuts: unavailableCapability(
          "GlobalShortcuts",
          reason,
          "Configure push-to-talk / summon shortcuts inside compositor keybinds or in-app controls.",
        ),
        remoteDesktop: unavailableCapability(
          "RemoteDesktop",
          reason,
          "Desktop input automation degrades cleanly to read-only screen awareness.",
        ),
        inputCapture: unavailableCapability(
          "InputCapture",
          reason,
          "Wayland InputCapture portal is unavailable without xdg-desktop-portal.",
        ),
        background: unavailableCapability(
          "Background",
          reason,
          "Use XDG autostart desktop entry in ~/.config/autostart/app.astranavi.Desktop.desktop.",
        ),
        notices: [reason],
      };
    }

    const backendImplInterfaces = new Map<string, Set<string>>();
    await Promise.all(
      detectedBackends.map(async (busName) => {
        const implDetails = await introspectWithRaw(busName, PORTAL_OBJECT_PATH);
        if (implDetails) {
          backendImplInterfaces.set(busName, implDetails.interfaces);
        }
      }),
    );

    const [
      scVersion,
      scSources,
      scCursors,
      gsVersion,
      rdVersion,
      rdDevices,
      icVersion,
      icSupportedCaps,
      bgVersion,
    ] = await Promise.all([
      frontendInterfaces.has(PORTAL_INTERFACES.ScreenCast)
        ? getUint32(PORTAL_BUS_NAME, PORTAL_OBJECT_PATH, PORTAL_INTERFACES.ScreenCast, "version")
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.ScreenCast)
        ? getUint32(
            PORTAL_BUS_NAME,
            PORTAL_OBJECT_PATH,
            PORTAL_INTERFACES.ScreenCast,
            "AvailableSourceTypes",
          )
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.ScreenCast)
        ? getUint32(
            PORTAL_BUS_NAME,
            PORTAL_OBJECT_PATH,
            PORTAL_INTERFACES.ScreenCast,
            "AvailableCursorModes",
          )
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.GlobalShortcuts)
        ? getUint32(
            PORTAL_BUS_NAME,
            PORTAL_OBJECT_PATH,
            PORTAL_INTERFACES.GlobalShortcuts,
            "version",
          )
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.RemoteDesktop)
        ? getUint32(PORTAL_BUS_NAME, PORTAL_OBJECT_PATH, PORTAL_INTERFACES.RemoteDesktop, "version")
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.RemoteDesktop)
        ? getUint32(
            PORTAL_BUS_NAME,
            PORTAL_OBJECT_PATH,
            PORTAL_INTERFACES.RemoteDesktop,
            "AvailableDeviceTypes",
          )
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.InputCapture)
        ? getUint32(PORTAL_BUS_NAME, PORTAL_OBJECT_PATH, PORTAL_INTERFACES.InputCapture, "version")
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.InputCapture)
        ? getUint32(
            PORTAL_BUS_NAME,
            PORTAL_OBJECT_PATH,
            PORTAL_INTERFACES.InputCapture,
            "SupportedCapabilities",
          )
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.Background)
        ? getUint32(PORTAL_BUS_NAME, PORTAL_OBJECT_PATH, PORTAL_INTERFACES.Background, "version")
        : Promise.resolve(null),
    ]);

    // 1. ScreenCast
    const screenCastBackendPresent =
      backendImplInterfaces.size === 0 ||
      [...backendImplInterfaces.values()].some((ifaces) =>
        ifaces.has(IMPL_PORTAL_INTERFACES.ScreenCast),
      );
    const screenCastAvailable =
      frontendInterfaces.has(PORTAL_INTERFACES.ScreenCast) &&
      scVersion !== null &&
      scVersion >= 1 &&
      (scSources === null || scSources > 0) &&
      screenCastBackendPresent;
    const screenCast: PortalInterfaceCapability = screenCastAvailable
      ? {
          name: "ScreenCast",
          dbusInterface: PORTAL_INTERFACES.ScreenCast,
          available: true,
          version: scVersion,
          sourceTypes: scSources,
          cursorModes: scCursors,
          supportsPersistMode: scVersion >= 4,
          reason: null,
          fallbackHint: null,
        }
      : unavailableCapability(
          "ScreenCast",
          `Portal ScreenCast is unavailable on ${session.desktop} (${session.compositor}).`,
          "Use grim (Sway/Hyprland) or spectacle (KDE) fallback for screen capture.",
        );

    // 2. GlobalShortcuts
    const gsBackendHint = backendSupportsGlobalShortcutsHint(
      session.compositor,
      detectedBackends,
      backendImplInterfaces,
    );
    const globalShortcutsAvailable =
      frontendInterfaces.has(PORTAL_INTERFACES.GlobalShortcuts) &&
      gsVersion !== null &&
      gsVersion >= 1 &&
      gsBackendHint.supported !== false;
    const globalShortcuts: PortalInterfaceCapability = globalShortcutsAvailable
      ? {
          name: "GlobalShortcuts",
          dbusInterface: PORTAL_INTERFACES.GlobalShortcuts,
          available: true,
          version: gsVersion,
          reason: null,
          fallbackHint: null,
        }
      : unavailableCapability(
          "GlobalShortcuts",
          gsBackendHint.detail ||
            `Portal GlobalShortcuts is not exposed by ${session.desktop} (${session.compositor}).`,
          session.compositor === "sway"
            ? "Bind a Sway bindsym shortcut (e.g. via IPC/CLI) or use in-window controls."
            : "Configure a compositor hotkey or use in-window push-to-talk controls.",
        );

    // 3. RemoteDesktop (gracefully unavailable on Hyprland & Sway!)
    const rdBackendHint = backendSupportsRemoteDesktopHint(
      session.compositor,
      detectedBackends,
      backendImplInterfaces,
    );
    const remoteDesktopAvailable =
      frontendInterfaces.has(PORTAL_INTERFACES.RemoteDesktop) &&
      rdVersion !== null &&
      rdVersion >= 1 &&
      (rdDevices === null || rdDevices > 0) &&
      rdBackendHint.supported !== false;
    const remoteDesktopFallback =
      session.compositor === "hyprland"
        ? "ScreenCast and GlobalShortcuts remain available via xdg-desktop-portal-hyprland; pointer/keyboard injection degrades cleanly to read-only awareness or explicit opt-in uinput/compositor helper."
        : session.compositor === "sway" || session.compositor === "wlroots-other"
          ? "ScreenCast remains available via xdg-desktop-portal-wlr; pointer/keyboard automation degrades cleanly to read-only awareness or opt-in wlroots virtual input."
          : "Desktop input injection degrades cleanly to read-only screen awareness.";
    const connectToEisMethodPresent = hasConnectToEisInIntrospection(frontendRawXml);
    const remoteDesktop: PortalInterfaceCapability = remoteDesktopAvailable
      ? {
          name: "RemoteDesktop",
          dbusInterface: PORTAL_INTERFACES.RemoteDesktop,
          available: true,
          version: rdVersion,
          deviceTypes: rdDevices,
          supportsPersistMode: rdVersion >= 2,
          supportsConnectToEis: connectToEisMethodPresent || rdVersion >= 2,
          reason: null,
          fallbackHint: null,
        }
      : unavailableCapability(
          "RemoteDesktop",
          rdBackendHint.detail ||
            (rdDevices === 0
              ? `Portal RemoteDesktop reports AvailableDeviceTypes=0 on ${session.desktop} (${session.compositor}).`
              : `Portal RemoteDesktop is unavailable on ${session.desktop} (${session.compositor}).`),
          remoteDesktopFallback,
        );

    // 4. InputCapture (`org.freedesktop.portal.InputCapture` / libei barrier capture)
    const inputCaptureBackendPresent =
      backendImplInterfaces.size === 0 ||
      [...backendImplInterfaces.values()].some((ifaces) =>
        ifaces.has(IMPL_PORTAL_INTERFACES.InputCapture),
      );
    const inputCaptureAvailable =
      frontendInterfaces.has(PORTAL_INTERFACES.InputCapture) &&
      icVersion !== null &&
      icVersion >= 1 &&
      (icSupportedCaps === null || icSupportedCaps > 0) &&
      inputCaptureBackendPresent;
    const inputCapture: PortalInterfaceCapability = inputCaptureAvailable
      ? {
          name: "InputCapture",
          dbusInterface: PORTAL_INTERFACES.InputCapture,
          available: true,
          version: icVersion,
          supportedCapabilities: icSupportedCaps,
          reason: null,
          fallbackHint: null,
        }
      : unavailableCapability(
          "InputCapture",
          `Portal InputCapture is unavailable on ${session.desktop} (${session.compositor}).`,
          "InputCapture degrades cleanly when the compositor lacks libei / InputCapture portal support.",
        );

    // 5. Background (org.freedesktop.portal.Background for Flatpak autostart/background permission)
    const backgroundAvailable =
      frontendInterfaces.has(PORTAL_INTERFACES.Background) &&
      (bgVersion === null || bgVersion >= 1);
    const background: PortalInterfaceCapability = backgroundAvailable
      ? {
          name: "Background",
          dbusInterface: PORTAL_INTERFACES.Background,
          available: true,
          version: bgVersion ?? 1,
          reason: null,
          fallbackHint: null,
        }
      : unavailableCapability(
          "Background",
          `Portal Background is unavailable on ${session.desktop} (${session.compositor}).`,
          "Use XDG autostart desktop entry in ~/.config/autostart/app.astranavi.Desktop.desktop.",
        );

    const notices: string[] = [];
    if (!screenCast.available && screenCast.reason) notices.push(screenCast.reason);
    if (!globalShortcuts.available && globalShortcuts.reason) notices.push(globalShortcuts.reason);
    if (!remoteDesktop.available && remoteDesktop.reason) {
      notices.push(`${remoteDesktop.reason} ${remoteDesktop.fallbackHint ?? ""}`.trim());
    }

    return {
      portalDaemonAvailable: true,
      ...session,
      detectedBackends,
      screenCast,
      globalShortcuts,
      remoteDesktop,
      inputCapture,
      background,
      notices,
    };
  } finally {
    if (ownsBus && bus) {
      bus.close();
    }
  }
}

function generatePortalToken(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function sanitizeToken(token: string): string {
  const cleaned = token.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 64);
  return cleaned.length > 0 ? cleaned : generatePortalToken("astra");
}

function sanitizeSessionKeyPart(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  return cleaned.length > 0 ? cleaned : "default";
}

/** Resolves a stable desktop session identifier for Wayland portal token keying. */
export function resolveWaylandDesktopSessionId(
  env: NodeJS.ProcessEnv = process.env,
  override?: string,
): string {
  if (override?.trim()) return sanitizeSessionKeyPart(override);
  const candidate =
    env["XDG_SESSION_ID"] ||
    env["WAYLAND_DISPLAY"] ||
    env["DESKTOP_SESSION"] ||
    env["XDG_CURRENT_DESKTOP"] ||
    "default";
  return sanitizeSessionKeyPart(candidate);
}

/** Builds the canonical `${compositor}:${desktopSessionId}` storage key for `portal-tokens.enc`. */
export function resolveWaylandTokenStorageKey(
  compositor: WaylandCompositor,
  env: NodeJS.ProcessEnv = process.env,
  desktopSessionIdOverride?: string,
): string {
  return `${compositor}:${resolveWaylandDesktopSessionId(env, desktopSessionIdOverride)}`;
}

/**
 * Probes Wayland XDG Desktop Portal capabilities including `ScreenCast`, `GlobalShortcuts`,
 * `RemoteDesktop` (`ConnectToEIS` capability), `org.freedesktop.portal.InputCapture`,
 * and session storage keying (`${compositor}:${desktopSessionId}`).
 */
export async function probeWaylandPortalCapabilities(options?: {
  env?: NodeJS.ProcessEnv;
  runner?: DbusCommandRunner;
  exists?: (path: string) => boolean;
  portalBus?: PortalDbusClient;
  openPortalBus?: () => Promise<PortalDbusClient>;
  desktopSessionId?: string;
}): Promise<WaylandPortalCapabilities> {
  const env = options?.env ?? process.env;
  const base = await probeXdgDesktopPortal(options);
  const desktopSessionId = resolveWaylandDesktopSessionId(env, options?.desktopSessionId);
  const tokenStorageKey = `${base.compositor}:${desktopSessionId}`;
  const rdVersion = base.remoteDesktop.version;
  const methodDetected = base.remoteDesktop.supportsConnectToEis === true;
  const connectToEisAvailable = base.remoteDesktop.available && methodDetected;
  const inputCapture: PortalInterfaceCapability =
    base.inputCapture ??
    unavailableCapability(
      "InputCapture",
      `Portal InputCapture is unavailable on ${base.desktop} (${base.compositor}).`,
      "InputCapture degrades cleanly when the compositor lacks libei / InputCapture portal support.",
    );
  return {
    ...base,
    desktopSessionId,
    tokenStorageKey,
    connectToEis: {
      available: connectToEisAvailable,
      methodDetected,
      remoteDesktopVersion: rdVersion,
      reason: connectToEisAvailable
        ? null
        : base.remoteDesktop.reason ??
          `RemoteDesktop.ConnectToEIS requires RemoteDesktop v2+ with EIS support on ${base.compositor}.`,
    },
    inputCapture,
  };
}

const PortalTokenRecordSchema = z.object({
  token: z.string().min(1).max(2048),
  updatedAt: z.string().min(1).max(64),
});

const PortalSessionTokensSchema = z.object({
  ScreenCast: PortalTokenRecordSchema.optional(),
  RemoteDesktop: PortalTokenRecordSchema.optional(),
});

const PortalTokenStoreStateSchema = z.object({
  schemaVersion: z.literal(1),
  entries: z.record(z.string().min(1).max(160), PortalSessionTokensSchema),
  updatedAt: z.string().min(1).max(64),
});

type PortalSessionTokens = z.infer<typeof PortalSessionTokensSchema>;
type PortalTokenStoreState = z.infer<typeof PortalTokenStoreStateSchema>;

/**
 * Persistent encrypted Wayland XDG Desktop Portal `restore_token` store (`portal-tokens.enc`)
 * keyed by `${compositor}:${desktopSessionId}`.
 *
 * Strictly obeys `CLM-60`: NEVER creates or writes `portal-tokens.enc` on virgin cold boot;
 * writes lazily ONLY when a token is saved, rotated, or deleted.
 */
export class PortalTokenStore {
  private readonly enc: EncryptedStore;
  private readonly doc: SealedDocument;
  private readonly nowMs: () => number;
  private state: PortalTokenStoreState | null = null;
  private opQueue: Promise<void> = Promise.resolve();

  constructor(options: { encryptedStore: EncryptedStore; nowMs?: () => number }) {
    this.enc = options.encryptedStore;
    this.nowMs = options.nowMs ?? Date.now;
    this.doc = new SealedDocument(
      join(this.enc.dataDir, "portal-tokens.json"),
      this.enc,
      PORTAL_TOKENS_SEALED_FILE,
    );
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const res = this.opQueue.then(fn);
    this.opQueue = res.then(
      () => undefined,
      () => undefined,
    );
    return res;
  }

  private emptyState(): PortalTokenStoreState {
    return {
      schemaVersion: 1,
      entries: {},
      updatedAt: new Date(this.nowMs()).toISOString(),
    };
  }

  private async loadInternal(): Promise<PortalTokenStoreState> {
    if (this.state) return this.state;
    try {
      const raw = await this.enc.readEncrypted(PORTAL_TOKENS_SEALED_FILE);
      const parsed = PortalTokenStoreStateSchema.safeParse(JSON.parse(raw.toString("utf8")));
      if (!parsed.success) {
        throw new Error(`Invalid schema in ${PORTAL_TOKENS_SEALED_FILE}: ${parsed.error.message}`);
      }
      this.state = parsed.data;
      return this.state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.state = this.emptyState();
        return this.state;
      }
      throw new Error(
        `Failed to unseal ${PORTAL_TOKENS_SEALED_FILE} (fail-closed): ${withoutSecrets(
          error instanceof Error ? error.message : String(error),
        )}`,
        { cause: error },
      );
    }
  }

  private async saveInternal(state: PortalTokenStoreState): Promise<void> {
    state.updatedAt = new Date(this.nowMs()).toISOString();
    const validated = PortalTokenStoreStateSchema.parse(state);
    await this.doc.write(`${JSON.stringify(validated, null, 2)}\n`);
    this.state = validated;
  }

  /** Reads a persisted restore_token without writing anything on cold boot. */
  getToken(storageKey: string, portal: "ScreenCast" | "RemoteDesktop"): Promise<string | null> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      return state.entries[storageKey]?.[portal]?.token ?? null;
    });
  }

  /** Lazily persists or rotates a `restore_token` sealed inside `portal-tokens.enc`. */
  setToken(
    storageKey: string,
    portal: "ScreenCast" | "RemoteDesktop",
    token: string | null,
  ): Promise<void> {
    return this.runSerialized(async () => {
      const trimmed = token?.trim() ?? "";
      const state = await this.loadInternal();
      if (!trimmed) {
        const entry = state.entries[storageKey];
        if (!entry || !entry[portal]) return;
        const nextEntry: PortalSessionTokens = {
          ...(portal !== "ScreenCast" && entry.ScreenCast ? { ScreenCast: entry.ScreenCast } : {}),
          ...(portal !== "RemoteDesktop" && entry.RemoteDesktop
            ? { RemoteDesktop: entry.RemoteDesktop }
            : {}),
        };
        if (!nextEntry.ScreenCast && !nextEntry.RemoteDesktop) {
          const nextEntries: Record<string, PortalSessionTokens> = {};
          for (const [k, v] of Object.entries(state.entries)) {
            if (k !== storageKey) nextEntries[k] = v;
          }
          state.entries = nextEntries;
        } else {
          state.entries[storageKey] = nextEntry;
        }
        await this.saveInternal(state);
        return;
      }
      const existing = state.entries[storageKey] ?? {};
      if (existing[portal]?.token === trimmed) return;
      state.entries[storageKey] = {
        ...existing,
        [portal]: {
          token: trimmed,
          updatedAt: new Date(this.nowMs()).toISOString(),
        },
      };
      await this.saveInternal(state);
    });
  }

  listKeys(): Promise<string[]> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      return Object.keys(state.entries).sort();
    });
  }

  async flush(): Promise<void> {
    await this.opQueue;
  }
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

/**
 * Persistent capability-gated Linux `xdg-desktop-portal` adapter for `ScreenCast`,
 * `GlobalShortcuts`, `RemoteDesktop`, `InputCapture`, and `Background`.
 *
 * Maintains a single persistent D-Bus session connection for the portal session lifetime
 * (so `xdg-desktop-portal` does not tear down sessions on connection close), subscribes to
 * `org.freedesktop.portal.Request::Response` BEFORE issuing every portal method call,
 * and persists/rotates encrypted `restore_token`s in `portal-tokens.enc` keyed by
 * `${compositor}:${desktopSessionId}` (lazy write ONLY on save/rotation).
 */
export class XdgDesktopPortalAdapter {
  private readonly env: NodeJS.ProcessEnv;
  private readonly runner: DbusCommandRunner;
  private readonly hasExplicitRunner: boolean;
  private readonly exists?: (path: string) => boolean;
  private readonly openPortalBusOverride?: () => Promise<PortalDbusClient>;
  private readonly tokenStore: PortalTokenStore | null;
  private readonly desktopSessionIdOverride?: string;
  private persistentBus: PortalDbusClient | null = null;
  private ownsPersistentBus = false;
  private cachedCapabilities: XdgPortalCapabilities | null = null;
  private readonly activeSessions = new Set<string>();
  private readonly restoreTokens = new Map<"ScreenCast" | "RemoteDesktop", string>();
  private persistedTokensLoaded = false;
  private pendingTokenSave: Promise<void> = Promise.resolve();
  private readonly signalUnsubscribers = new Set<() => void>();

  constructor(options?: {
    env?: NodeJS.ProcessEnv;
    runner?: DbusCommandRunner;
    exists?: (path: string) => boolean;
    portalBus?: PortalDbusClient;
    openPortalBus?: () => Promise<PortalDbusClient>;
    encryptedStore?: EncryptedStore | null;
    tokenStore?: PortalTokenStore | null;
    desktopSessionId?: string;
    nowMs?: () => number;
  }) {
    this.env = options?.env ?? process.env;
    this.runner = options?.runner ?? defaultRunner;
    this.hasExplicitRunner = options?.runner !== undefined;
    this.exists = options?.exists;
    this.openPortalBusOverride = options?.openPortalBus;
    this.desktopSessionIdOverride = options?.desktopSessionId;
    this.tokenStore =
      options?.tokenStore ??
      (options?.encryptedStore
        ? new PortalTokenStore({
            encryptedStore: options.encryptedStore,
            ...(options.nowMs ? { nowMs: options.nowMs } : {}),
          })
        : null);
    if (options?.portalBus) {
      this.persistentBus = options.portalBus;
      this.ownsPersistentBus = false;
    }
  }

  tokenStorageKey(): string {
    const session = detectWaylandCompositor(this.env, this.exists);
    return resolveWaylandTokenStorageKey(
      session.compositor,
      this.env,
      this.desktopSessionIdOverride,
    );
  }

  invalidateCache(): void {
    this.cachedCapabilities = null;
  }

  isPersistentBusConnected(): boolean {
    return this.persistentBus !== null && this.persistentBus.isOpen;
  }

  persistentBusUniqueName(): string | null {
    return this.persistentBus && this.persistentBus.isOpen ? this.persistentBus.uniqueName : null;
  }

  getRestoreToken(portal: "ScreenCast" | "RemoteDesktop"): string | null {
    return this.restoreTokens.get(portal) ?? null;
  }

  async loadPersistedRestoreTokens(): Promise<void> {
    if (!this.tokenStore || this.persistedTokensLoaded) return;
    this.persistedTokensLoaded = true;
    const key = this.tokenStorageKey();
    const [sc, rd] = await Promise.all([
      this.tokenStore.getToken(key, "ScreenCast"),
      this.tokenStore.getToken(key, "RemoteDesktop"),
    ]);
    if (sc && !this.restoreTokens.has("ScreenCast")) this.restoreTokens.set("ScreenCast", sc);
    if (rd && !this.restoreTokens.has("RemoteDesktop")) this.restoreTokens.set("RemoteDesktop", rd);
  }

  async getPersistedRestoreToken(portal: "ScreenCast" | "RemoteDesktop"): Promise<string | null> {
    await this.loadPersistedRestoreTokens();
    return this.restoreTokens.get(portal) ?? null;
  }

  private persistRestoreToken(
    portal: "ScreenCast" | "RemoteDesktop",
    token: string | null,
  ): Promise<void> {
    const trimmed = token?.trim() ?? "";
    if (trimmed) {
      this.restoreTokens.set(portal, trimmed);
    } else {
      this.restoreTokens.delete(portal);
    }
    const store = this.tokenStore;
    if (!store) return Promise.resolve();
    const key = this.tokenStorageKey();
    const task = this.pendingTokenSave
      .catch(() => undefined)
      .then(() => store.setToken(key, portal, trimmed || null));
    this.pendingTokenSave = task.catch(() => undefined);
    return task;
  }

  setRestoreToken(portal: "ScreenCast" | "RemoteDesktop", token: string | null): void {
    void this.persistRestoreToken(portal, token);
  }

  async saveRestoreToken(
    portal: "ScreenCast" | "RemoteDesktop",
    token: string | null,
  ): Promise<void> {
    await this.persistRestoreToken(portal, token);
  }

  async flushRestoreTokens(): Promise<void> {
    await this.pendingTokenSave;
    await this.tokenStore?.flush();
  }

  activeSessionHandles(): string[] {
    return [...this.activeSessions];
  }

  private shouldPreferPersistentBus(): boolean {
    if (this.persistentBus || this.openPortalBusOverride) return true;
    // Keep explicit mock-runner callers deterministic when they pass an env without a bus address.
    if (this.hasExplicitRunner && sessionBusAddress(this.env) === null) return false;
    return sessionBusAddress(this.env) !== null;
  }

  private async ensurePersistentBus(timeoutMs = 3_000): Promise<PortalDbusClient | null> {
    if (this.persistentBus && this.persistentBus.isOpen) {
      return this.persistentBus;
    }
    this.persistentBus = null;
    if (!this.shouldPreferPersistentBus()) return null;
    try {
      const bus = this.openPortalBusOverride
        ? await this.openPortalBusOverride()
        : await PortalDbusConnection.openFromEnv(this.env, timeoutMs);
      this.persistentBus = bus;
      this.ownsPersistentBus = true;
      if (bus instanceof PortalDbusConnection) {
        bus.onClose(() => {
          if (this.persistentBus === bus) {
            this.persistentBus = null;
            this.activeSessions.clear();
          }
        });
      }
      return bus;
    } catch {
      return null;
    }
  }

  async probe(force = false): Promise<XdgPortalCapabilities> {
    if (!force && this.cachedCapabilities) {
      return this.cachedCapabilities;
    }
    const bus = await this.ensurePersistentBus(2_500);
    const caps = await probeXdgDesktopPortal({
      env: this.env,
      runner: this.runner,
      exists: this.exists,
      ...(bus ? { portalBus: bus } : {}),
    });
    this.cachedCapabilities = caps;
    return caps;
  }

  /**
   * Creates a persistent portal `ScreenCast` session (`CreateSession`, plus `SelectSources`
   * with optional `restore_token` handoff when connected over the persistent D-Bus client).
   */
  async createScreenCastSession(options?: {
    sourceTypes?: number;
    cursorMode?: number;
    persistMode?: 0 | 1 | 2;
    sessionToken?: string;
    restoreToken?: string;
    selectSources?: boolean;
    /**
     * When true, `ScreenCast.SelectSources()` is participating in a combined RemoteDesktop+ScreenCast
     * session where `RemoteDesktop.SelectDevices()` is the SOLE `restore_token` owner per spec:
     * `restore_token` and `persist_mode` are strictly omitted from `ScreenCast.SelectSources()`.
     */
    combinedWithRemoteDesktop?: boolean;
    timeoutMs?: number;
  }): Promise<PortalOperationResult<ScreenCastSessionResult>> {
    await this.loadPersistedRestoreTokens();
    const caps = await this.probe();
    if (!caps.screenCast.available) {
      return {
        ok: false,
        unsupported: true,
        portal: "ScreenCast",
        compositor: caps.compositor,
        reason: caps.screenCast.reason ?? "ScreenCast portal is unavailable.",
        fallbackHint: caps.screenCast.fallbackHint,
      };
    }

    const handleToken = generatePortalToken("astra_sc_req");
    const sessionHandleToken = options?.sessionToken
      ? sanitizeToken(options.sessionToken)
      : generatePortalToken("astra_sc_sess");
    const requestedSources =
      options?.sourceTypes ??
      (SCREENCAST_SOURCE_TYPES.MONITOR | SCREENCAST_SOURCE_TYPES.WINDOW);
    const availableSources = caps.screenCast.sourceTypes ?? requestedSources;
    const effectiveSources = (requestedSources & availableSources) || availableSources;
    const cursorMode = options?.cursorMode ?? SCREENCAST_CURSOR_MODES.EMBEDDED;
    const combined = options?.combinedWithRemoteDesktop === true;
    const persistMode =
      !combined && caps.screenCast.supportsPersistMode ? (options?.persistMode ?? 2) : 0;
    const restoreToken = combined
      ? undefined
      : options?.restoreToken?.trim() || this.restoreTokens.get("ScreenCast") || undefined;

    const bus = await this.ensurePersistentBus();
    if (bus) {
      try {
        const timeoutMs = options?.timeoutMs ?? 15_000;
        const createRes = await bus.callPortalRequest({
          iface: PORTAL_INTERFACES.ScreenCast,
          member: "CreateSession",
          signature: "a{sv}",
          body: [
            {
              handle_token: dbusVariant("s", handleToken),
              session_handle_token: dbusVariant("s", sessionHandleToken),
            },
          ],
          handleToken,
          timeoutMs,
        });
        if (createRes.responseCode !== 0) {
          return {
            ok: false,
            unsupported: false,
            cancelled: createRes.responseCode === 1,
            portal: "ScreenCast",
            compositor: caps.compositor,
            reason:
              createRes.responseCode === 1
                ? "ScreenCast session creation was cancelled by the user."
                : `ScreenCast CreateSession rejected (response=${createRes.responseCode}).`,
            fallbackHint: caps.screenCast.fallbackHint,
          };
        }
        const sessionHandle =
          typeof createRes.results["session_handle"] === "string"
            ? createRes.results["session_handle"]
            : `/org/freedesktop/portal/desktop/session/${bus.uniqueName.replace(/^:/, "").replace(/\./g, "_")}/${sessionHandleToken}`;
        this.activeSessions.add(sessionHandle);

        if (options?.selectSources !== false) {
          const selectToken = generatePortalToken("astra_sc_sel");
          const selectOpts: Record<string, DbusValue> = {
            handle_token: dbusVariant("s", selectToken),
            types: dbusVariant("u", effectiveSources),
            cursor_mode: dbusVariant("u", cursorMode),
            ...(!combined && caps.screenCast.supportsPersistMode
              ? { persist_mode: dbusVariant("u", persistMode) }
              : {}),
            ...(!combined && restoreToken ? { restore_token: dbusVariant("s", restoreToken) } : {}),
          };
          const selectRes = await bus.callPortalRequest({
            iface: PORTAL_INTERFACES.ScreenCast,
            member: "SelectSources",
            signature: "oa{sv}",
            body: [sessionHandle, selectOpts],
            handleToken: selectToken,
            timeoutMs,
          });
          if (selectRes.responseCode !== 0) {
            await this.closeSession(sessionHandle);
            return {
              ok: false,
              unsupported: false,
              cancelled: selectRes.responseCode === 1,
              portal: "ScreenCast",
              compositor: caps.compositor,
              reason:
                selectRes.responseCode === 1
                  ? "ScreenCast source selection was cancelled by the user."
                  : `ScreenCast SelectSources failed (response=${selectRes.responseCode}).`,
              fallbackHint: caps.screenCast.fallbackHint,
            };
          }
        }

        return {
          ok: true,
          portal: "ScreenCast",
          compositor: caps.compositor,
          data: {
            requestPath: createRes.requestPath,
            sessionHandleToken,
            sessionHandle,
            sourceTypes: effectiveSources,
            cursorMode,
            persistMode,
            ...(restoreToken ? { restoreToken } : {}),
          },
        };
      } catch (error) {
        return {
          ok: false,
          unsupported: false,
          portal: "ScreenCast",
          compositor: caps.compositor,
          reason: `ScreenCast CreateSession failed: ${error instanceof Error ? error.message : String(error)}`,
          fallbackHint: caps.screenCast.fallbackHint,
        };
      }
    }

    try {
      const out = await this.runner(
        "busctl",
        [
          "--user",
          "call",
          PORTAL_BUS_NAME,
          PORTAL_OBJECT_PATH,
          PORTAL_INTERFACES.ScreenCast,
          "CreateSession",
          "a{sv}",
          "2",
          "handle_token",
          "s",
          handleToken,
          "session_handle_token",
          "s",
          sessionHandleToken,
        ],
        5_000,
      );
      const requestPath =
        parseDbusObjectPathReply(out) ??
        `/org/freedesktop/portal/desktop/request/local/${handleToken}`;
      return {
        ok: true,
        portal: "ScreenCast",
        compositor: caps.compositor,
        data: {
          requestPath,
          sessionHandleToken,
          sourceTypes: effectiveSources,
          cursorMode,
          persistMode,
          ...(restoreToken ? { restoreToken } : {}),
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "ScreenCast",
        compositor: caps.compositor,
        reason: `ScreenCast CreateSession failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.screenCast.fallbackHint,
      };
    }
  }

  /** Starts an active persistent `ScreenCast` session, returning PipeWire node IDs and `restore_token`. */
  async startScreenCastSession(
    sessionHandle: string,
    options?: { parentWindow?: string; timeoutMs?: number },
  ): Promise<PortalOperationResult<ScreenCastStartResult>> {
    const caps = await this.probe();
    const bus = await this.ensurePersistentBus();
    if (!bus) {
      return {
        ok: false,
        unsupported: true,
        portal: "ScreenCast",
        compositor: caps.compositor,
        reason: "Persistent D-Bus session bus is required to start a ScreenCast session.",
        fallbackHint: caps.screenCast.fallbackHint,
      };
    }
    const handleToken = generatePortalToken("astra_sc_start");
    try {
      const res = await bus.callPortalRequest({
        iface: PORTAL_INTERFACES.ScreenCast,
        member: "Start",
        signature: "osa{sv}",
        body: [
          sessionHandle,
          options?.parentWindow ?? "",
          { handle_token: dbusVariant("s", handleToken) },
        ],
        handleToken,
        timeoutMs: options?.timeoutMs ?? 20_000,
      });
      if (res.responseCode !== 0) {
        return {
          ok: false,
          unsupported: false,
          cancelled: res.responseCode === 1,
          portal: "ScreenCast",
          compositor: caps.compositor,
          reason:
            res.responseCode === 1
              ? "ScreenCast start was cancelled by the user."
              : `ScreenCast Start failed (response=${res.responseCode}).`,
          fallbackHint: caps.screenCast.fallbackHint,
        };
      }
      const nodeIds = extractStreamNodeIds(res.results);
      const restoreToken =
        typeof res.results["restore_token"] === "string" && res.results["restore_token"].trim()
          ? res.results["restore_token"].trim()
          : undefined;
      if (restoreToken) {
        await this.persistRestoreToken("ScreenCast", restoreToken);
      }
      return {
        ok: true,
        portal: "ScreenCast",
        compositor: caps.compositor,
        data: {
          requestPath: res.requestPath,
          sessionHandle,
          nodeIds,
          ...(restoreToken ? { restoreToken } : {}),
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "ScreenCast",
        compositor: caps.compositor,
        reason: `ScreenCast Start failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.screenCast.fallbackHint,
      };
    }
  }

  /**
   * Captures a single PNG screen frame via the `ScreenCast` portal + PipeWire (`gst-launch-1.0`).
   * Uses the persistent D-Bus session client so the PipeWire stream remains alive throughout
   * `gst-launch-1.0` capture and captures any returned `restore_token` for future calls.
   */
  async captureScreenFrame(
    outPath: string,
    options?: { timeoutMs?: number; sessionToken?: string; restoreToken?: string },
  ): Promise<PortalOperationResult<{ nodeId?: number; outPath: string; restoreToken?: string }>> {
    const caps = await this.probe();
    const timeoutMs = options?.timeoutMs ?? 8_000;
    const session = await this.createScreenCastSession({
      sourceTypes: SCREENCAST_SOURCE_TYPES.MONITOR,
      cursorMode: SCREENCAST_CURSOR_MODES.EMBEDDED,
      persistMode: 2,
      sessionToken: options?.sessionToken,
      restoreToken: options?.restoreToken,
      timeoutMs,
    });
    if (!session.ok) {
      return session;
    }

    if (session.data.sessionHandle && this.isPersistentBusConnected()) {
      const started = await this.startScreenCastSession(session.data.sessionHandle, { timeoutMs });
      if (!started.ok) {
        await this.closeSession(session.data.sessionHandle);
        return started;
      }
      const nodeId = started.data.nodeIds[0] ?? null;
      if (nodeId === null || !/^\d+$/.test(String(nodeId))) {
        await this.closeSession(session.data.sessionHandle);
        return {
          ok: false,
          unsupported: true,
          portal: "ScreenCast",
          compositor: caps.compositor,
          reason: "ScreenCast Start did not yield a PipeWire stream node ID.",
          fallbackHint:
            caps.screenCast.fallbackHint ??
            "Use grim (wlroots), gnome-screenshot (GNOME), or spectacle (KDE).",
        };
      }
      try {
        await this.runner(
          "gst-launch-1.0",
          [
            "-q",
            "pipewiresrc",
            `path=${nodeId}`,
            "num-buffers=1",
            "!",
            "videoconvert",
            "!",
            "pngenc",
            "!",
            "filesink",
            `location=${outPath}`,
          ],
          timeoutMs,
        );
        return {
          ok: true,
          portal: "ScreenCast",
          compositor: caps.compositor,
          data: {
            nodeId,
            outPath,
            ...(started.data.restoreToken ? { restoreToken: started.data.restoreToken } : {}),
          },
        };
      } catch (error) {
        return {
          ok: false,
          unsupported: false,
          portal: "ScreenCast",
          compositor: caps.compositor,
          reason: `ScreenCast frame capture failed: ${error instanceof Error ? error.message : String(error)}`,
          fallbackHint: caps.screenCast.fallbackHint,
        };
      } finally {
        await this.closeSession(session.data.sessionHandle);
      }
    }

    const sessionPath = `/org/freedesktop/portal/desktop/session/astra/${session.data.sessionHandleToken}`;
    try {
      const startOut = await this.runner(
        "busctl",
        [
          "--user",
          "call",
          PORTAL_BUS_NAME,
          PORTAL_OBJECT_PATH,
          PORTAL_INTERFACES.ScreenCast,
          "Start",
          "osa{sv}",
          sessionPath,
          "",
          "0",
        ],
        timeoutMs,
      );
      const nodeId = parsePipeWireNodeId(startOut);
      if (nodeId === null || !/^\d+$/.test(String(nodeId))) {
        return {
          ok: false,
          unsupported: true,
          portal: "ScreenCast",
          compositor: caps.compositor,
          reason: "ScreenCast Start did not yield a synchronous PipeWire node ID.",
          fallbackHint:
            caps.screenCast.fallbackHint ??
            "Use grim (wlroots), gnome-screenshot (GNOME), or spectacle (KDE).",
        };
      }

      await this.runner(
        "gst-launch-1.0",
        [
          "-q",
          "pipewiresrc",
          `path=${nodeId}`,
          "num-buffers=1",
          "!",
          "videoconvert",
          "!",
          "pngenc",
          "!",
          "filesink",
          `location=${outPath}`,
        ],
        timeoutMs,
      );
      return {
        ok: true,
        portal: "ScreenCast",
        compositor: caps.compositor,
        data: { nodeId, outPath },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "ScreenCast",
        compositor: caps.compositor,
        reason: `ScreenCast frame capture failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.screenCast.fallbackHint,
      };
    }
  }

  /**
   * Creates a persistent `GlobalShortcuts` portal session and binds hotkeys on Hyprland/KDE/GNOME 48+.
   * Subscribes to `Request::Response` BEFORE `CreateSession` and `BindShortcuts`, and optionally
   * listens for `Activated` / `Deactivated` signals on the persistent connection.
   */
  async bindGlobalShortcuts(
    shortcuts: readonly GlobalShortcutSpec[],
    options?: {
      sessionToken?: string;
      parentWindow?: string;
      timeoutMs?: number;
      onActivated?: (shortcutId: string, timestamp: bigint) => void;
      onDeactivated?: (shortcutId: string, timestamp: bigint) => void;
    },
  ): Promise<PortalOperationResult<GlobalShortcutsBindResult>> {
    const caps = await this.probe();
    if (!caps.globalShortcuts.available) {
      return {
        ok: false,
        unsupported: true,
        portal: "GlobalShortcuts",
        compositor: caps.compositor,
        reason: caps.globalShortcuts.reason ?? "GlobalShortcuts portal is unavailable.",
        fallbackHint: caps.globalShortcuts.fallbackHint,
      };
    }

    const validShortcuts = shortcuts
      .map((s) => ({
        id: s.id.trim(),
        description: s.description.trim(),
        preferredTrigger: s.preferredTrigger?.trim(),
      }))
      .filter((s) => s.id.length > 0 && s.description.length > 0);
    if (validShortcuts.length === 0) {
      return {
        ok: false,
        unsupported: false,
        portal: "GlobalShortcuts",
        compositor: caps.compositor,
        reason: "At least one shortcut with non-empty id and description is required.",
        fallbackHint: null,
      };
    }

    const handleToken = generatePortalToken("astra_gs_req");
    const sessionHandleToken = options?.sessionToken
      ? sanitizeToken(options.sessionToken)
      : generatePortalToken("astra_gs_sess");

    const bus = await this.ensurePersistentBus();
    if (bus) {
      try {
        const timeoutMs = options?.timeoutMs ?? 15_000;
        const createRes = await bus.callPortalRequest({
          iface: PORTAL_INTERFACES.GlobalShortcuts,
          member: "CreateSession",
          signature: "a{sv}",
          body: [
            {
              handle_token: dbusVariant("s", handleToken),
              session_handle_token: dbusVariant("s", sessionHandleToken),
            },
          ],
          handleToken,
          timeoutMs,
        });
        if (createRes.responseCode !== 0) {
          return {
            ok: false,
            unsupported: false,
            cancelled: createRes.responseCode === 1,
            portal: "GlobalShortcuts",
            compositor: caps.compositor,
            reason:
              createRes.responseCode === 1
                ? "GlobalShortcuts session creation was cancelled by the user."
                : `GlobalShortcuts CreateSession failed (response=${createRes.responseCode}).`,
            fallbackHint: caps.globalShortcuts.fallbackHint,
          };
        }

        const sessionHandle =
          typeof createRes.results["session_handle"] === "string"
            ? createRes.results["session_handle"]
            : `/org/freedesktop/portal/desktop/session/${bus.uniqueName.replace(/^:/, "").replace(/\./g, "_")}/${sessionHandleToken}`;
        this.activeSessions.add(sessionHandle);

        const bindToken = generatePortalToken("astra_gs_bind");
        const shortcutEntries: readonly DbusValue[] = validShortcuts.map((s) => [
          s.id,
          {
            description: dbusVariant("s", s.description),
            ...(s.preferredTrigger
              ? { preferred_trigger: dbusVariant("s", s.preferredTrigger) }
              : {}),
          },
        ]);
        const bindRes = await bus.callPortalRequest({
          iface: PORTAL_INTERFACES.GlobalShortcuts,
          member: "BindShortcuts",
          signature: "oa(sa{sv})sa{sv}",
          body: [
            sessionHandle,
            shortcutEntries,
            options?.parentWindow ?? "",
            { handle_token: dbusVariant("s", bindToken) },
          ],
          handleToken: bindToken,
          timeoutMs,
        });
        if (bindRes.responseCode !== 0) {
          await this.closeSession(sessionHandle);
          return {
            ok: false,
            unsupported: false,
            cancelled: bindRes.responseCode === 1,
            portal: "GlobalShortcuts",
            compositor: caps.compositor,
            reason:
              bindRes.responseCode === 1
                ? "GlobalShortcuts binding was cancelled by the user."
                : `GlobalShortcuts BindShortcuts failed (response=${bindRes.responseCode}).`,
            fallbackHint: caps.globalShortcuts.fallbackHint,
          };
        }

        let unsubscribeSignals: (() => void) | undefined;
        if (options?.onActivated || options?.onDeactivated) {
          const actRule = `type='signal',interface='${PORTAL_INTERFACES.GlobalShortcuts}',member='Activated'`;
          const deactRule = `type='signal',interface='${PORTAL_INTERFACES.GlobalShortcuts}',member='Deactivated'`;
          await bus.addMatch(actRule, 3_000);
          await bus.addMatch(deactRule, 3_000);
          const off = bus.onSignal((sig) => {
            if (sig.interface !== PORTAL_INTERFACES.GlobalShortcuts) return;
            if (sig.body[0] !== sessionHandle) return;
            const id = typeof sig.body[1] === "string" ? sig.body[1] : "";
            const ts = typeof sig.body[2] === "bigint" ? sig.body[2] : BigInt(Number(sig.body[2] ?? 0));
            if (sig.member === "Activated") options.onActivated?.(id, ts);
            else if (sig.member === "Deactivated") options.onDeactivated?.(id, ts);
          });
          const cleanup = (): void => {
            off();
            this.signalUnsubscribers.delete(cleanup);
            void bus.removeMatch(actRule);
            void bus.removeMatch(deactRule);
          };
          unsubscribeSignals = cleanup;
          this.signalUnsubscribers.add(cleanup);
        }

        return {
          ok: true,
          portal: "GlobalShortcuts",
          compositor: caps.compositor,
          data: {
            requestPath: bindRes.requestPath,
            sessionHandleToken,
            sessionHandle,
            shortcutIds: validShortcuts.map((s) => s.id),
            ...(unsubscribeSignals ? { unsubscribeSignals } : {}),
          },
        };
      } catch (error) {
        return {
          ok: false,
          unsupported: false,
          portal: "GlobalShortcuts",
          compositor: caps.compositor,
          reason: `GlobalShortcuts CreateSession failed: ${error instanceof Error ? error.message : String(error)}`,
          fallbackHint: caps.globalShortcuts.fallbackHint,
        };
      }
    }

    try {
      const out = await this.runner(
        "busctl",
        [
          "--user",
          "call",
          PORTAL_BUS_NAME,
          PORTAL_OBJECT_PATH,
          PORTAL_INTERFACES.GlobalShortcuts,
          "CreateSession",
          "a{sv}",
          "2",
          "handle_token",
          "s",
          handleToken,
          "session_handle_token",
          "s",
          sessionHandleToken,
        ],
        5_000,
      );
      const requestPath =
        parseDbusObjectPathReply(out) ??
        `/org/freedesktop/portal/desktop/request/local/${handleToken}`;
      return {
        ok: true,
        portal: "GlobalShortcuts",
        compositor: caps.compositor,
        data: {
          requestPath,
          sessionHandleToken,
          shortcutIds: validShortcuts.map((s) => s.id),
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "GlobalShortcuts",
        compositor: caps.compositor,
        reason: `GlobalShortcuts CreateSession failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.globalShortcuts.fallbackHint,
      };
    }
  }

  /**
   * Creates a persistent `RemoteDesktop` portal session on GNOME/KDE (`CreateSession`,
   * optional `SelectDevices` with `restore_token` handoff, and optional `Start`).
   * On Hyprland or Sway (where `RemoteDesktop` is not implemented), returns
   * `{ ok: false, unsupported: true }` cleanly without issuing any D-Bus call.
   */
  async createRemoteDesktopSession(options?: {
    deviceTypes?: number;
    persistMode?: 0 | 1 | 2;
    sessionToken?: string;
    restoreToken?: string;
    selectDevices?: boolean;
    start?: boolean;
    parentWindow?: string;
    timeoutMs?: number;
  }): Promise<PortalOperationResult<RemoteDesktopSessionResult>> {
    await this.loadPersistedRestoreTokens();
    const caps = await this.probe();
    if (!caps.remoteDesktop.available) {
      return {
        ok: false,
        unsupported: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: caps.remoteDesktop.reason ?? "RemoteDesktop portal is unavailable.",
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }

    const handleToken = generatePortalToken("astra_rd_req");
    const sessionHandleToken = options?.sessionToken
      ? sanitizeToken(options.sessionToken)
      : generatePortalToken("astra_rd_sess");
    const requestedDevices =
      options?.deviceTypes ??
      (REMOTE_DESKTOP_DEVICE_TYPES.KEYBOARD | REMOTE_DESKTOP_DEVICE_TYPES.POINTER);
    const availableDevices = caps.remoteDesktop.deviceTypes ?? requestedDevices;
    const effectiveDevices = (requestedDevices & availableDevices) || availableDevices;
    const persistMode = caps.remoteDesktop.supportsPersistMode ? (options?.persistMode ?? 2) : 0;
    let restoreToken =
      options?.restoreToken?.trim() || this.restoreTokens.get("RemoteDesktop") || undefined;

    const bus = await this.ensurePersistentBus();
    if (bus) {
      try {
        const timeoutMs = options?.timeoutMs ?? 15_000;
        const createRes = await bus.callPortalRequest({
          iface: PORTAL_INTERFACES.RemoteDesktop,
          member: "CreateSession",
          signature: "a{sv}",
          body: [
            {
              handle_token: dbusVariant("s", handleToken),
              session_handle_token: dbusVariant("s", sessionHandleToken),
            },
          ],
          handleToken,
          timeoutMs,
        });
        if (createRes.responseCode !== 0) {
          return {
            ok: false,
            unsupported: false,
            cancelled: createRes.responseCode === 1,
            portal: "RemoteDesktop",
            compositor: caps.compositor,
            reason:
              createRes.responseCode === 1
                ? "RemoteDesktop session creation was cancelled by the user."
                : `RemoteDesktop CreateSession failed (response=${createRes.responseCode}).`,
            fallbackHint: caps.remoteDesktop.fallbackHint,
          };
        }

        const sessionHandle =
          typeof createRes.results["session_handle"] === "string"
            ? createRes.results["session_handle"]
            : `/org/freedesktop/portal/desktop/session/${bus.uniqueName.replace(/^:/, "").replace(/\./g, "_")}/${sessionHandleToken}`;
        this.activeSessions.add(sessionHandle);

        if (options?.selectDevices !== false) {
          const selToken = generatePortalToken("astra_rd_sel");
          const selOpts: Record<string, DbusValue> = {
            handle_token: dbusVariant("s", selToken),
            types: dbusVariant("u", effectiveDevices),
            ...(caps.remoteDesktop.supportsPersistMode
              ? { persist_mode: dbusVariant("u", persistMode) }
              : {}),
            ...(restoreToken ? { restore_token: dbusVariant("s", restoreToken) } : {}),
          };
          const selRes = await bus.callPortalRequest({
            iface: PORTAL_INTERFACES.RemoteDesktop,
            member: "SelectDevices",
            signature: "oa{sv}",
            body: [sessionHandle, selOpts],
            handleToken: selToken,
            timeoutMs,
          });
          if (selRes.responseCode !== 0) {
            await this.closeSession(sessionHandle);
            return {
              ok: false,
              unsupported: false,
              cancelled: selRes.responseCode === 1,
              portal: "RemoteDesktop",
              compositor: caps.compositor,
              reason:
                selRes.responseCode === 1
                  ? "RemoteDesktop device selection was cancelled by the user."
                  : `RemoteDesktop SelectDevices failed (response=${selRes.responseCode}).`,
              fallbackHint: caps.remoteDesktop.fallbackHint,
            };
          }
        }

        if (options?.start) {
          const startToken = generatePortalToken("astra_rd_start");
          const startRes = await bus.callPortalRequest({
            iface: PORTAL_INTERFACES.RemoteDesktop,
            member: "Start",
            signature: "osa{sv}",
            body: [
              sessionHandle,
              options.parentWindow ?? "",
              { handle_token: dbusVariant("s", startToken) },
            ],
            handleToken: startToken,
            timeoutMs,
          });
          if (startRes.responseCode !== 0) {
            await this.closeSession(sessionHandle);
            return {
              ok: false,
              unsupported: false,
              cancelled: startRes.responseCode === 1,
              portal: "RemoteDesktop",
              compositor: caps.compositor,
              reason:
                startRes.responseCode === 1
                  ? "RemoteDesktop start was cancelled by the user."
                  : `RemoteDesktop Start failed (response=${startRes.responseCode}).`,
              fallbackHint: caps.remoteDesktop.fallbackHint,
            };
          }
          const returnedToken =
            typeof startRes.results["restore_token"] === "string" &&
            startRes.results["restore_token"].trim()
              ? startRes.results["restore_token"].trim()
              : undefined;
          if (returnedToken) {
            restoreToken = returnedToken;
            await this.persistRestoreToken("RemoteDesktop", returnedToken);
          }
        }

        return {
          ok: true,
          portal: "RemoteDesktop",
          compositor: caps.compositor,
          data: {
            requestPath: createRes.requestPath,
            sessionHandleToken,
            sessionHandle,
            deviceTypes: effectiveDevices,
            persistMode,
            ...(restoreToken ? { restoreToken } : {}),
          },
        };
      } catch (error) {
        return {
          ok: false,
          unsupported: false,
          portal: "RemoteDesktop",
          compositor: caps.compositor,
          reason: `RemoteDesktop CreateSession failed: ${error instanceof Error ? error.message : String(error)}`,
          fallbackHint: caps.remoteDesktop.fallbackHint,
        };
      }
    }

    try {
      const out = await this.runner(
        "busctl",
        [
          "--user",
          "call",
          PORTAL_BUS_NAME,
          PORTAL_OBJECT_PATH,
          PORTAL_INTERFACES.RemoteDesktop,
          "CreateSession",
          "a{sv}",
          "2",
          "handle_token",
          "s",
          handleToken,
          "session_handle_token",
          "s",
          sessionHandleToken,
        ],
        5_000,
      );
      const requestPath =
        parseDbusObjectPathReply(out) ??
        `/org/freedesktop/portal/desktop/request/local/${handleToken}`;
      return {
        ok: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        data: {
          requestPath,
          sessionHandleToken,
          deviceTypes: effectiveDevices,
          persistMode,
          ...(restoreToken ? { restoreToken } : {}),
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: `RemoteDesktop CreateSession failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }
  }

  /** Preflights and prepares a `RemoteDesktop` portal session cleanly without throwing on unsupported compositors. */
  async ensureRemoteDesktopReady(options?: {
    deviceTypes?: number;
    persistMode?: 0 | 1 | 2;
    sessionToken?: string;
    restoreToken?: string;
  }): Promise<PortalOperationResult<RemoteDesktopSessionResult>> {
    return this.createRemoteDesktopSession(options);
  }

  /**
   * Starts a combined `RemoteDesktop` + `ScreenCast` Wayland portal session per Freedesktop spec:
   * 1. `RemoteDesktop.CreateSession()`
   * 2. `RemoteDesktop.SelectDevices()` — SOLE `restore_token` and `persist_mode` owner!
   * 3. `ScreenCast.SelectSources()` on the SAME `sessionHandle` — strictly OMITTING
   *    `restore_token` and `persist_mode` (never duplicating token ownership!).
   * 4. `RemoteDesktop.Start()` — extracts PipeWire stream node IDs and persists/rotates the
   *    returned `restore_token` encrypted inside `portal-tokens.enc` keyed by
   *    `${compositor}:${desktopSessionId}`.
   */
  async createCombinedRemoteDesktopScreenCastSession(options?: {
    deviceTypes?: number;
    sourceTypes?: number;
    cursorMode?: number;
    persistMode?: 0 | 1 | 2;
    sessionToken?: string;
    restoreToken?: string;
    parentWindow?: string;
    timeoutMs?: number;
  }): Promise<PortalOperationResult<CombinedRemoteDesktopScreenCastResult>> {
    await this.loadPersistedRestoreTokens();
    const caps = await this.probe();
    if (!caps.remoteDesktop.available) {
      return {
        ok: false,
        unsupported: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: caps.remoteDesktop.reason ?? "RemoteDesktop portal is unavailable.",
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }
    if (!caps.screenCast.available) {
      return {
        ok: false,
        unsupported: true,
        portal: "ScreenCast",
        compositor: caps.compositor,
        reason: caps.screenCast.reason ?? "ScreenCast portal is unavailable.",
        fallbackHint: caps.screenCast.fallbackHint,
      };
    }

    const bus = await this.ensurePersistentBus();
    if (!bus) {
      return {
        ok: false,
        unsupported: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: "Persistent D-Bus session bus is required for combined RemoteDesktop+ScreenCast sessions.",
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }

    const timeoutMs = options?.timeoutMs ?? 20_000;
    const handleToken = generatePortalToken("astra_rdsc_req");
    const sessionHandleToken = options?.sessionToken
      ? sanitizeToken(options.sessionToken)
      : generatePortalToken("astra_rdsc_sess");
    const requestedDevices =
      options?.deviceTypes ??
      (REMOTE_DESKTOP_DEVICE_TYPES.KEYBOARD | REMOTE_DESKTOP_DEVICE_TYPES.POINTER);
    const availableDevices = caps.remoteDesktop.deviceTypes ?? requestedDevices;
    const effectiveDevices = (requestedDevices & availableDevices) || availableDevices;

    const requestedSources =
      options?.sourceTypes ??
      (SCREENCAST_SOURCE_TYPES.MONITOR | SCREENCAST_SOURCE_TYPES.WINDOW);
    const availableSources = caps.screenCast.sourceTypes ?? requestedSources;
    const effectiveSources = (requestedSources & availableSources) || availableSources;
    const cursorMode = options?.cursorMode ?? SCREENCAST_CURSOR_MODES.EMBEDDED;
    const persistMode = caps.remoteDesktop.supportsPersistMode ? (options?.persistMode ?? 2) : 0;
    let restoreToken =
      options?.restoreToken?.trim() || this.restoreTokens.get("RemoteDesktop") || undefined;

    try {
      // Step 1: RemoteDesktop.CreateSession
      const createRes = await bus.callPortalRequest({
        iface: PORTAL_INTERFACES.RemoteDesktop,
        member: "CreateSession",
        signature: "a{sv}",
        body: [
          {
            handle_token: dbusVariant("s", handleToken),
            session_handle_token: dbusVariant("s", sessionHandleToken),
          },
        ],
        handleToken,
        timeoutMs,
      });
      if (createRes.responseCode !== 0) {
        return {
          ok: false,
          unsupported: false,
          cancelled: createRes.responseCode === 1,
          portal: "RemoteDesktop",
          compositor: caps.compositor,
          reason: `Combined RemoteDesktop CreateSession failed (response=${createRes.responseCode}).`,
          fallbackHint: caps.remoteDesktop.fallbackHint,
        };
      }
      const sessionHandle =
        typeof createRes.results["session_handle"] === "string"
          ? createRes.results["session_handle"]
          : `/org/freedesktop/portal/desktop/session/${bus.uniqueName.replace(/^:/, "").replace(/\./g, "_")}/${sessionHandleToken}`;
      this.activeSessions.add(sessionHandle);

      // Step 2: RemoteDesktop.SelectDevices — SOLE restore_token & persist_mode owner!
      const selDevToken = generatePortalToken("astra_rdsc_dev");
      const selDevOpts: Record<string, DbusValue> = {
        handle_token: dbusVariant("s", selDevToken),
        types: dbusVariant("u", effectiveDevices),
        ...(caps.remoteDesktop.supportsPersistMode
          ? { persist_mode: dbusVariant("u", persistMode) }
          : {}),
        ...(restoreToken ? { restore_token: dbusVariant("s", restoreToken) } : {}),
      };
      const selDevRes = await bus.callPortalRequest({
        iface: PORTAL_INTERFACES.RemoteDesktop,
        member: "SelectDevices",
        signature: "oa{sv}",
        body: [sessionHandle, selDevOpts],
        handleToken: selDevToken,
        timeoutMs,
      });
      if (selDevRes.responseCode !== 0) {
        await this.closeSession(sessionHandle);
        return {
          ok: false,
          unsupported: false,
          cancelled: selDevRes.responseCode === 1,
          portal: "RemoteDesktop",
          compositor: caps.compositor,
          reason: `Combined RemoteDesktop SelectDevices failed (response=${selDevRes.responseCode}).`,
          fallbackHint: caps.remoteDesktop.fallbackHint,
        };
      }

      // Step 3: ScreenCast.SelectSources on SAME sessionHandle — NEVER passes restore_token or persist_mode!
      const selSrcToken = generatePortalToken("astra_rdsc_src");
      const selSrcOpts: Record<string, DbusValue> = {
        handle_token: dbusVariant("s", selSrcToken),
        types: dbusVariant("u", effectiveSources),
        cursor_mode: dbusVariant("u", cursorMode),
      };
      const selSrcRes = await bus.callPortalRequest({
        iface: PORTAL_INTERFACES.ScreenCast,
        member: "SelectSources",
        signature: "oa{sv}",
        body: [sessionHandle, selSrcOpts],
        handleToken: selSrcToken,
        timeoutMs,
      });
      if (selSrcRes.responseCode !== 0) {
        await this.closeSession(sessionHandle);
        return {
          ok: false,
          unsupported: false,
          cancelled: selSrcRes.responseCode === 1,
          portal: "ScreenCast",
          compositor: caps.compositor,
          reason: `Combined ScreenCast SelectSources failed (response=${selSrcRes.responseCode}).`,
          fallbackHint: caps.screenCast.fallbackHint,
        };
      }

      // Step 4: RemoteDesktop.Start — rotates & persists restore_token encrypted in portal-tokens.enc
      const startToken = generatePortalToken("astra_rdsc_start");
      const startRes = await bus.callPortalRequest({
        iface: PORTAL_INTERFACES.RemoteDesktop,
        member: "Start",
        signature: "osa{sv}",
        body: [
          sessionHandle,
          options?.parentWindow ?? "",
          { handle_token: dbusVariant("s", startToken) },
        ],
        handleToken: startToken,
        timeoutMs,
      });
      if (startRes.responseCode !== 0) {
        await this.closeSession(sessionHandle);
        return {
          ok: false,
          unsupported: false,
          cancelled: startRes.responseCode === 1,
          portal: "RemoteDesktop",
          compositor: caps.compositor,
          reason: `Combined RemoteDesktop Start failed (response=${startRes.responseCode}).`,
          fallbackHint: caps.remoteDesktop.fallbackHint,
        };
      }

      const nodeIds = extractStreamNodeIds(startRes.results);
      const returnedToken =
        typeof startRes.results["restore_token"] === "string" &&
        startRes.results["restore_token"].trim()
          ? startRes.results["restore_token"].trim()
          : undefined;
      if (returnedToken) {
        restoreToken = returnedToken;
        await this.persistRestoreToken("RemoteDesktop", returnedToken);
      }

      return {
        ok: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        data: {
          requestPath: startRes.requestPath,
          sessionHandleToken,
          sessionHandle,
          deviceTypes: effectiveDevices,
          sourceTypes: effectiveSources,
          cursorMode,
          persistMode,
          nodeIds,
          ...(restoreToken ? { restoreToken } : {}),
          tokenStorageKey: this.tokenStorageKey(),
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: `Combined RemoteDesktop+ScreenCast session failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }
  }

  /**
   * Connects an active `RemoteDesktop` session to the compositor's libei EIS socket via
   * `org.freedesktop.portal.RemoteDesktop.ConnectToEIS`, degrading cleanly when unsupported.
   */
  async connectToEis(
    sessionHandle: string,
    options?: { timeoutMs?: number },
  ): Promise<PortalOperationResult<ConnectToEisResult>> {
    const caps = await this.probe();
    if (!caps.remoteDesktop.available || !caps.remoteDesktop.supportsConnectToEis) {
      return {
        ok: false,
        unsupported: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: `RemoteDesktop.ConnectToEIS is unavailable on ${caps.compositor}.`,
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }
    const bus = await this.ensurePersistentBus();
    if (!bus) {
      return {
        ok: false,
        unsupported: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: "Persistent D-Bus session bus is required for RemoteDesktop.ConnectToEIS.",
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }
    try {
      const reply = await bus.call(
        PORTAL_BUS_NAME,
        PORTAL_OBJECT_PATH,
        PORTAL_INTERFACES.RemoteDesktop,
        "ConnectToEIS",
        "oa{sv}",
        [sessionHandle, {}],
        { timeoutMs: options?.timeoutMs ?? 5_000 },
      );
      const fdOrToken = typeof reply[0] === "number" ? reply[0] : null;
      return {
        ok: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        data: {
          sessionHandle,
          connected: true,
          fdOrToken,
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: `RemoteDesktop.ConnectToEIS failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }
  }

  /**
   * Invokes `org.freedesktop.portal.Background::RequestBackground` over the persistent D-Bus
   * session client (subscribing to `Request::Response` BEFORE issuing the call), enabling
   * sandbox-safe Flatpak login autostart and background operation.
   */
  async requestBackground(
    options: BackgroundRequestOptions = {},
  ): Promise<PortalOperationResult<BackgroundRequestResult>> {
    const caps = await this.probe();
    if (caps.background && !caps.background.available) {
      return {
        ok: false,
        unsupported: true,
        portal: "Background",
        compositor: caps.compositor,
        reason: caps.background.reason ?? "Background portal is unavailable.",
        fallbackHint: caps.background.fallbackHint,
      };
    }

    const bus = await this.ensurePersistentBus();
    if (!bus) {
      return {
        ok: false,
        unsupported: true,
        portal: "Background",
        compositor: caps.compositor,
        reason: "Persistent D-Bus session bus is unavailable for Background.RequestBackground.",
        fallbackHint:
          "Use XDG autostart desktop entry in ~/.config/autostart/app.astranavi.Desktop.desktop.",
      };
    }

    const handleToken = generatePortalToken("astra_bg_req");
    const autostart = options.autostart === true;
    const reason = (
      options.reason ??
      (autostart
        ? "Start Astra Navi Desktop when you log in."
        : "Keep Astra Navi Desktop available in the background.")
    ).trim();
    const portalOpts: Record<string, DbusValue> = {
      handle_token: dbusVariant("s", handleToken),
      reason: dbusVariant("s", reason),
      autostart: dbusVariant("b", autostart),
      ...(options.commandline && options.commandline.length > 0
        ? { commandline: dbusVariant("as", [...options.commandline]) }
        : {}),
      ...(typeof options.dbusActivatable === "boolean"
        ? { "dbus-activatable": dbusVariant("b", options.dbusActivatable) }
        : {}),
    };

    try {
      const res = await bus.callPortalRequest({
        iface: PORTAL_INTERFACES.Background,
        member: "RequestBackground",
        signature: "sa{sv}",
        body: [options.parentWindow ?? "", portalOpts],
        handleToken,
        timeoutMs: options.timeoutMs ?? 15_000,
      });
      if (res.responseCode !== 0) {
        return {
          ok: false,
          unsupported: false,
          cancelled: res.responseCode === 1,
          portal: "Background",
          compositor: caps.compositor,
          reason:
            res.responseCode === 1
              ? "Background / autostart permission request was cancelled by the user."
              : `Background.RequestBackground rejected (response=${res.responseCode}).`,
          fallbackHint: caps.background?.fallbackHint ?? null,
        };
      }
      return {
        ok: true,
        portal: "Background",
        compositor: caps.compositor,
        data: {
          requestPath: res.requestPath,
          background: res.results["background"] === true,
          autostart: res.results["autostart"] === true,
          responseCode: res.responseCode,
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "Background",
        compositor: caps.compositor,
        reason: `Background.RequestBackground failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.background?.fallbackHint ?? null,
      };
    }
  }

  /** Closes an active portal session (`org.freedesktop.portal.Session.Close`) on the persistent bus. */
  async closeSession(sessionHandle: string): Promise<void> {
    this.activeSessions.delete(sessionHandle);
    const bus = this.persistentBus;
    if (!bus || !bus.isOpen) return;
    await bus
      .call(PORTAL_BUS_NAME, sessionHandle, PORTAL_SESSION_INTERFACE, "Close", "", [], {
        timeoutMs: 2_000,
      })
      .catch(() => undefined);
  }

  /** Closes all active portal sessions and tears down the persistent D-Bus connection. */
  async dispose(): Promise<void> {
    for (const unsub of [...this.signalUnsubscribers]) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors.
      }
    }
    this.signalUnsubscribers.clear();

    const handles = [...this.activeSessions];
    this.activeSessions.clear();
    for (const handle of handles) {
      await this.closeSession(handle);
    }

    if (this.ownsPersistentBus && this.persistentBus) {
      this.persistentBus.close();
    }
    this.persistentBus = null;
    this.ownsPersistentBus = false;
  }
}

/** Formats a concise human-readable diagnostic line summarizing portal readiness for UI/selfCheck. */
export function summarizeXdgPortalCapabilities(caps: XdgPortalCapabilities): string {
  if (!caps.portalDaemonAvailable) {
    return `Wayland portal (${caps.compositor}): xdg-desktop-portal unreachable`;
  }
  const tag = (cap: PortalInterfaceCapability): string =>
    cap.available ? `${cap.name}=v${cap.version ?? "?"}` : `${cap.name}=unavailable`;
  const parts = [tag(caps.screenCast), tag(caps.globalShortcuts), tag(caps.remoteDesktop)];
  return `Wayland portal (${caps.compositor}): ${parts.join(", ")}`;
}

export { BusError };
