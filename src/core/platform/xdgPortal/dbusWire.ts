import { createConnection, type Socket } from "node:net";
import {
  BusError,
  DBUS_INTERFACE,
  DBUS_PATH,
  DBUS_SERVICE,
  openSessionBus,
  sessionBusAddress,
  unixSocketOf,
} from "../../sessionBus.ts";
import {
  DBUS_VARIANT_TAG,
  PORTAL_BUS_NAME,
  PORTAL_OBJECT_PATH,
  PORTAL_REQUEST_INTERFACE,
} from "./constants.ts";
import type {
  DbusDict,
  DbusValue,
  DbusVariant,
  PortalDbusClient,
  PortalDbusMessage,
  PortalOutgoingDbusMessage,
  PortalRequestResponse,
  PortalSignalEvent,
} from "./types.ts";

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
