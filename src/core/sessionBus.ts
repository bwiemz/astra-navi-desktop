import { createConnection, type Socket } from "node:net";
// A D-Bus address is written the POSIX way on every system, whatever `node:path` is here.
import { posix } from "node:path";

/**
 * A small client for the D-Bus session bus: enough for her to ask the window manager a
 * question and take the answer straight back, with nothing written anywhere on the way.
 * It connects over the bus's Unix socket only (never TCP), signs in as the user
 * (EXTERNAL), calls methods, and serves objects of its own. Values are plain ones only:
 * strings, object paths, signatures, 32-bit integers, booleans and bytes.
 *
 * Written here rather than taken as a dependency: the project has none for D-Bus, and the
 * command-line tools (`dbus-send`, `gdbus`, `busctl`) can call but cannot receive a call.
 */

export type BusValue = string | number | boolean;

/** An error the bus or the other side answered with, under its D-Bus error name. */
export class BusError extends Error {
  readonly errorName: string;
  constructor(errorName: string, detail: string) {
    super(`${errorName}: ${detail}`);
    this.errorName = errorName;
  }
}

/** A method call made to an object this connection serves. */
export interface BusCall {
  /** The caller's unique name, as the bus itself stamped it: it cannot be forged. */
  readonly sender: string;
  readonly path: string;
  readonly interface: string | undefined;
  readonly member: string;
  readonly signature: string;
  readonly body: readonly BusValue[];
}

/** Answers a call: what to reply with (sync or async), or nothing for an empty reply. Throw a `BusError` to refuse. */
export type BusCallReply = { signature: string; body: readonly BusValue[] } | undefined;
export type BusCallHandler = (call: BusCall) => BusCallReply | Promise<BusCallReply>;

export const DBUS_SERVICE = "org.freedesktop.DBus";
export const DBUS_PATH = "/org/freedesktop/DBus";
export const DBUS_INTERFACE = "org.freedesktop.DBus";

const LITTLE_ENDIAN = 0x6c; // 'l'
const BIG_ENDIAN = 0x42; // 'B'

const METHOD_CALL = 1;
const METHOD_RETURN = 2;
const ERROR = 3;

const NO_REPLY_EXPECTED = 0x1;
/** Not to start a program to take a call: unless asked, she only talks to what is running. */
const NO_AUTO_START = 0x2;

const FIELD_PATH = 1;
const FIELD_INTERFACE = 2;
const FIELD_MEMBER = 3;
const FIELD_ERROR_NAME = 4;
const FIELD_REPLY_SERIAL = 5;
const FIELD_DESTINATION = 6;
const FIELD_SENDER = 7;
const FIELD_SIGNATURE = 8;

/** Far above any answer she asks for; a bigger message ends the connection. */
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const MAX_AUTH_LINE = 512;
const SUPPORTED_TYPES = "sogyuib";
const OBJECT_PATH_RE = /^\/(?:[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)*)?$/;

// ---------- addresses ----------

/**
 * The session bus's address as the environment gives it: `DBUS_SESSION_BUS_ADDRESS`, or the
 * user's bus in `$XDG_RUNTIME_DIR`, as libdbus and sd-bus look for it. Null when neither is set.
 */
export function sessionBusAddress(env: NodeJS.ProcessEnv = process.env): string | null {
  const given = env["DBUS_SESSION_BUS_ADDRESS"]?.trim();
  if (given) return given;
  const runtime = env["XDG_RUNTIME_DIR"]?.trim();
  return runtime && posix.isAbsolute(runtime) ? `unix:path=${posix.join(runtime, "bus")}` : null;
}

function unescapeAddressValue(value: string): string | null {
  if (/%(?![0-9A-Fa-f]{2})/.test(value)) return null;
  const parts: Buffer[] = [];
  let at = 0;
  for (const escape of value.matchAll(/%([0-9A-Fa-f]{2})/g)) {
    parts.push(Buffer.from(value.slice(at, escape.index), "utf8"));
    parts.push(Buffer.from([Number.parseInt(escape[1] ?? "0", 16)]));
    at = escape.index + escape[0].length;
  }
  parts.push(Buffer.from(value.slice(at), "utf8"));
  return Buffer.concat(parts).toString("utf8");
}

/**
 * The Unix socket of the first usable entry in a D-Bus address list: `unix:path=` or, on
 * Linux, `unix:abstract=`. Everything else (`tcp:`, `nonce-tcp:`, `unixexec:`, `launchd:`,
 * `autolaunch:`) is refused, so what she asks the window manager never crosses a network.
 */
export function unixSocketOf(address: string): string | null {
  for (const entry of address.split(";")) {
    const colon = entry.indexOf(":");
    if (colon <= 0 || entry.slice(0, colon) !== "unix") continue;
    const params = new Map<string, string>();
    for (const pair of entry.slice(colon + 1).split(",")) {
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const value = unescapeAddressValue(pair.slice(eq + 1));
      if (value !== null) params.set(pair.slice(0, eq), value);
    }
    const path = params.get("path");
    if (path && posix.isAbsolute(path)) return path;
    const abstract = params.get("abstract");
    if (abstract && process.platform === "linux") return `\0${abstract}`;
  }
  return null;
}

// ---------- the wire format ----------

class Writer {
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
    this.reserve(pad);
    this.buf.fill(0, this.length, this.length + pad);
    this.length += pad;
  }

  byte(value: number): void {
    this.reserve(1);
    this.buf[this.length++] = value & 0xff;
  }

  uint32(value: number): void {
    this.align(4);
    this.reserve(4);
    this.buf.writeUInt32LE(value >>> 0, this.length);
    this.length += 4;
  }

  int32(value: number): void {
    this.align(4);
    this.reserve(4);
    this.buf.writeInt32LE(value | 0, this.length);
    this.length += 4;
  }

  patchUint32(at: number, value: number): void {
    this.buf.writeUInt32LE(value >>> 0, at);
  }

  private raw(bytes: Buffer): void {
    this.reserve(bytes.length + 1);
    bytes.copy(this.buf, this.length);
    this.length += bytes.length;
    this.buf[this.length++] = 0;
  }

  string(value: string): void {
    if (value.includes("\0")) throw new Error("A D-Bus string cannot hold a NUL character.");
    const bytes = Buffer.from(value, "utf8");
    this.uint32(bytes.length);
    this.raw(bytes);
  }

  signature(value: string): void {
    const bytes = Buffer.from(value, "ascii");
    if (bytes.length > 255) throw new Error("A D-Bus signature is at most 255 characters.");
    this.byte(bytes.length);
    this.raw(bytes);
  }

  value(type: string, value: BusValue): void {
    switch (type) {
      case "s":
        this.string(String(value));
        return;
      case "o":
        if (typeof value !== "string" || !OBJECT_PATH_RE.test(value))
          throw new Error("Not a D-Bus object path.");
        this.string(value);
        return;
      case "g":
        assertSignature(String(value));
        this.signature(String(value));
        return;
      case "b":
        if (typeof value !== "boolean") throw new Error("A D-Bus boolean must be true or false.");
        this.uint32(value ? 1 : 0);
        return;
      case "y":
        this.byte(integerIn(value, 0, 0xff));
        return;
      case "u":
        this.uint32(integerIn(value, 0, 0xffffffff));
        return;
      case "i":
        this.int32(integerIn(value, -0x80000000, 0x7fffffff));
        return;
      default:
        throw new Error(`The D-Bus type "${type}" is not supported here.`);
    }
  }

  bytes(): Buffer {
    return this.buf.subarray(0, this.length);
  }
}

function integerIn(value: BusValue, low: number, high: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < low || value > high) {
    throw new Error("A D-Bus integer is out of range.");
  }
  return value;
}

function assertSignature(signature: string): void {
  for (const type of signature) {
    if (!SUPPORTED_TYPES.includes(type)) {
      throw new Error(`The D-Bus type "${type}" is not supported here.`);
    }
  }
}

class Reader {
  pos: number;
  private readonly buf: Buffer;
  private readonly little: boolean;
  constructor(buf: Buffer, little: boolean, start: number) {
    this.buf = buf;
    this.little = little;
    this.pos = start;
  }

  private need(count: number): void {
    if (this.pos + count > this.buf.length) throw new Error("A D-Bus message ended early.");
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

  uint32(): number {
    this.align(4);
    this.need(4);
    const value = this.little ? this.buf.readUInt32LE(this.pos) : this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return value;
  }

  int32(): number {
    this.align(4);
    this.need(4);
    const value = this.little ? this.buf.readInt32LE(this.pos) : this.buf.readInt32BE(this.pos);
    this.pos += 4;
    return value;
  }

  private text(length: number, encoding: "utf8" | "ascii"): string {
    this.need(length + 1);
    if (this.buf[this.pos + length] !== 0) throw new Error("A D-Bus string is not terminated.");
    const text = this.buf.toString(encoding, this.pos, this.pos + length);
    this.pos += length + 1;
    return text;
  }

  string(): string {
    return this.text(this.uint32(), "utf8");
  }

  signature(): string {
    return this.text(this.byte(), "ascii");
  }

  value(type: string): BusValue {
    switch (type) {
      case "s":
      case "o":
        return this.string();
      case "g":
        return this.signature();
      case "b":
        return this.uint32() !== 0;
      case "y":
        return this.byte();
      case "u":
        return this.uint32();
      case "i":
        return this.int32();
      default:
        throw new Error(`The D-Bus type "${type}" is not supported here.`);
    }
  }
}

export interface BusMessage {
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
  /** Null when the body holds a type this client does not read. */
  body: BusValue[] | null;
}

const align8 = (n: number): number => n + ((8 - (n % 8)) % 8);

/** The whole length of the message starting `head`, once its first 16 bytes are there. */
export function messageLength(head: Buffer): number | null {
  if (head.length < 16) return null;
  const endian = head[0];
  if (endian !== LITTLE_ENDIAN && endian !== BIG_ENDIAN) {
    throw new Error("Not a D-Bus message.");
  }
  const little = endian === LITTLE_ENDIAN;
  const bodyLength = little ? head.readUInt32LE(4) : head.readUInt32BE(4);
  const fieldsLength = little ? head.readUInt32LE(12) : head.readUInt32BE(12);
  return align8(16 + fieldsLength) + bodyLength;
}

/** Reads one whole message, in either byte order. */
export function decodeMessage(buf: Buffer): BusMessage {
  const total = messageLength(buf);
  if (total === null || total > buf.length) throw new Error("A D-Bus message ended early.");
  const little = buf[0] === LITTLE_ENDIAN;
  if (buf[3] !== 1) throw new Error("Not a D-Bus protocol version this client speaks.");
  const reader = new Reader(buf.subarray(0, total), little, 12);
  const fieldsEnd = 16 + reader.uint32();
  const message: BusMessage = {
    type: buf[1] ?? 0,
    flags: buf[2] ?? 0,
    serial: little ? buf.readUInt32LE(8) : buf.readUInt32BE(8),
    signature: "",
    body: [],
  };
  while (reader.pos < fieldsEnd) {
    reader.align(8);
    const code = reader.byte();
    const type = reader.signature();
    if (type.length !== 1) throw new Error("A D-Bus header field this client does not read.");
    const value = reader.value(type);
    if (code === FIELD_PATH) message.path = String(value);
    else if (code === FIELD_INTERFACE) message.interface = String(value);
    else if (code === FIELD_MEMBER) message.member = String(value);
    else if (code === FIELD_ERROR_NAME) message.errorName = String(value);
    else if (code === FIELD_REPLY_SERIAL) message.replySerial = Number(value);
    else if (code === FIELD_DESTINATION) message.destination = String(value);
    else if (code === FIELD_SENDER) message.sender = String(value);
    else if (code === FIELD_SIGNATURE) message.signature = String(value);
  }
  if (reader.pos !== fieldsEnd) throw new Error("A D-Bus header is malformed.");
  reader.pos = align8(fieldsEnd);
  const body: BusValue[] = [];
  for (const type of message.signature) {
    if (!SUPPORTED_TYPES.includes(type)) {
      message.body = null;
      return message;
    }
    body.push(reader.value(type));
  }
  message.body = body;
  return message;
}

export interface OutgoingMessage {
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
  body?: readonly BusValue[];
}

/** Writes one message, little-endian. */
export function encodeMessage(message: OutgoingMessage): Buffer {
  const signature = message.signature ?? "";
  const values = message.body ?? [];
  assertSignature(signature);
  if (signature.length !== values.length) {
    throw new Error("A D-Bus message's values do not match its signature.");
  }
  const body = new Writer();
  for (let i = 0; i < values.length; i++) body.value(signature[i] ?? "", values[i] ?? "");

  const head = new Writer();
  head.byte(LITTLE_ENDIAN);
  head.byte(message.type);
  head.byte(message.flags ?? 0);
  head.byte(1);
  head.uint32(body.length);
  head.uint32(message.serial);
  const lengthAt = head.length;
  head.uint32(0);
  head.align(8);
  const fieldsStart = head.length;
  const field = (code: number, type: string, value: BusValue | undefined): void => {
    if (value === undefined) return;
    head.align(8);
    head.byte(code);
    head.signature(type);
    head.value(type, value);
  };
  field(FIELD_PATH, "o", message.path);
  field(FIELD_INTERFACE, "s", message.interface);
  field(FIELD_MEMBER, "s", message.member);
  field(FIELD_ERROR_NAME, "s", message.errorName);
  field(FIELD_REPLY_SERIAL, "u", message.replySerial);
  field(FIELD_DESTINATION, "s", message.destination);
  if (signature) field(FIELD_SIGNATURE, "g", signature);
  head.patchUint32(lengthAt, head.length - fieldsStart);
  head.align(8);
  return Buffer.concat([head.bytes(), body.bytes()]);
}

// ---------- the connection ----------

interface Pending {
  resolve: (body: BusValue[]) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class SessionBus {
  private readonly pending = new Map<number, Pending>();
  private readonly served = new Map<string, BusCallHandler>();
  private incoming: Buffer = Buffer.alloc(0);
  private serial = 0;
  private closed = false;
  private name = "";
  private readonly socket: Socket;

  private constructor(socket: Socket) {
    this.socket = socket;
  }

  /** Connects to the bus at `address` and signs in. Refuses any address that is not a Unix socket. */
  static async open(address: string, timeoutMs = 3000): Promise<SessionBus> {
    const path = unixSocketOf(address);
    if (path === null) throw new Error("The session bus is not on a local Unix socket.");
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error("The session bus needs a Unix user.");
    const socket = createConnection({ path });
    const bus = new SessionBus(socket);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        bus.signIn(uid),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("The session bus did not answer.")), timeoutMs);
        }),
      ]);
      const [unique] = await bus.call(DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE, "Hello", "", [], {
        timeoutMs,
      });
      if (typeof unique !== "string" || !unique.startsWith(":")) {
        throw new Error("The session bus gave no name.");
      }
      bus.name = unique;
      return bus;
    } catch (error) {
      bus.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The name the bus gave this connection (":1.234"). */
  get uniqueName(): string {
    return this.name;
  }

  get isOpen(): boolean {
    return !this.closed;
  }

  /** From here on the connection does not keep the program running by itself. */
  unref(): void {
    this.socket.unref();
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
          if (line.length > MAX_AUTH_LINE) fail(new Error("The session bus answered strangely."));
          return;
        }
        this.socket.off("data", onData);
        if (!line.startsWith("OK ")) {
          reject(new Error("The session bus would not let her in."));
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
      this.socket.on("close", () => this.shut(new Error("The session bus connection closed.")));
      this.socket.once("connect", () => {
        const id = Buffer.from(String(uid), "ascii").toString("hex");
        this.socket.write(
          Buffer.concat([Buffer.from([0]), Buffer.from(`AUTH EXTERNAL ${id}\r\n`)]),
        );
      });
    });
  }

  private receive(data: Buffer): void {
    this.incoming = this.incoming.length ? Buffer.concat([this.incoming, data]) : data;
    try {
      for (;;) {
        const length = messageLength(this.incoming);
        if (length === null) return;
        if (length > MAX_MESSAGE_BYTES) throw new Error("A D-Bus message was too large.");
        if (this.incoming.length < length) return;
        const raw = this.incoming.subarray(0, length);
        this.incoming = this.incoming.subarray(length);
        this.dispatch(decodeMessage(raw));
      }
    } catch (error) {
      this.close(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private dispatch(message: BusMessage): void {
    if (message.type === METHOD_RETURN || message.type === ERROR) {
      const waiting =
        message.replySerial === undefined ? undefined : this.pending.get(message.replySerial);
      if (!waiting || message.replySerial === undefined) return;
      this.pending.delete(message.replySerial);
      clearTimeout(waiting.timer);
      if (message.type === METHOD_RETURN) {
        waiting.resolve(message.body ?? []);
      } else {
        const detail = message.body?.[0];
        waiting.reject(
          new BusError(
            message.errorName ?? "org.freedesktop.DBus.Error.Failed",
            String(detail ?? ""),
          ),
        );
      }
      return;
    }
    if (message.type !== METHOD_CALL) return; // signals: nothing here listens for any
    const replyWanted = (message.flags & NO_REPLY_EXPECTED) === 0 && message.sender !== undefined;
    const refuse = (errorName: string, detail: string): void => {
      if (!replyWanted) return;
      this.send({
        type: ERROR,
        serial: this.nextSerial(),
        errorName,
        replySerial: message.serial,
        destination: message.sender,
        signature: "s",
        body: [detail],
      });
    };
    const handler = message.path === undefined ? undefined : this.served.get(message.path);
    if (!handler || message.member === undefined || message.sender === undefined) {
      refuse("org.freedesktop.DBus.Error.UnknownObject", "Nothing is served here.");
      return;
    }
    if (message.body === null) {
      refuse("org.freedesktop.DBus.Error.InvalidArgs", "Unsupported arguments.");
      return;
    }
    const replyError = (error: unknown): void => {
      if (this.closed) return;
      // The reason is a fixed one of this program's: nothing the caller sent is echoed back.
      if (error instanceof BusError) refuse(error.errorName, "Refused.");
      else refuse("org.freedesktop.DBus.Error.Failed", "Failed.");
    };
    const replyOk = (result: BusCallReply): void => {
      if (!replyWanted || this.closed) return;
      this.send({
        type: METHOD_RETURN,
        serial: this.nextSerial(),
        replySerial: message.serial,
        destination: message.sender,
        signature: result?.signature ?? "",
        body: result?.body ?? [],
      });
    };
    let result: BusCallReply | Promise<BusCallReply>;
    try {
      result = handler({
        sender: message.sender,
        path: message.path ?? "",
        interface: message.interface,
        member: message.member,
        signature: message.signature,
        body: message.body,
      });
    } catch (error) {
      replyError(error);
      return;
    }
    if (result instanceof Promise) {
      void result.then(replyOk, replyError);
      return;
    }
    replyOk(result);
  }

  private nextSerial(): number {
    this.serial = this.serial >= 0xffffffff ? 1 : this.serial + 1;
    return this.serial;
  }

  private send(message: OutgoingMessage): void {
    if (this.closed) throw new Error("The session bus connection is closed.");
    this.socket.write(encodeMessage(message));
  }

  /** Calls a method and resolves with the values of its reply; rejects with a `BusError` on an error reply. */
  call(
    destination: string,
    path: string,
    iface: string,
    member: string,
    signature = "",
    body: readonly BusValue[] = [],
    options: {
      timeoutMs?: number;
      /** Lets the bus start the service asked for when it is not running (see `NO_AUTO_START`). */
      mayStartService?: boolean;
    } = {},
  ): Promise<BusValue[]> {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error("The session bus connection is closed."));
        return;
      }
      const serial = this.nextSerial();
      let bytes: Buffer;
      try {
        bytes = encodeMessage({
          type: METHOD_CALL,
          flags: options.mayStartService === true ? 0 : NO_AUTO_START,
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
        reject(new Error(`No answer to ${member} on the session bus.`));
      }, options.timeoutMs ?? 3000);
      this.pending.set(serial, { resolve, reject, timer });
      this.socket.write(bytes);
    });
  }

  /** Serves calls to `path` with `handler`, until `unserve` or `close`. */
  serve(path: string, handler: BusCallHandler): void {
    if (!OBJECT_PATH_RE.test(path)) throw new Error("Not a D-Bus object path.");
    this.served.set(path, handler);
  }

  unserve(path: string): void {
    this.served.delete(path);
  }

  private shut(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.served.clear();
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(error);
    }
    this.pending.clear();
  }

  /** Ends the connection; anything still waiting for a reply is rejected. */
  close(error: Error = new Error("The session bus connection is closed.")): void {
    this.shut(error);
    this.socket.destroy();
  }
}

/** Connects to the session bus named by the environment. */
export function openSessionBus(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs?: number,
): Promise<SessionBus> {
  const address = sessionBusAddress(env);
  if (address === null) return Promise.reject(new Error("There is no session bus."));
  return SessionBus.open(address, timeoutMs);
}
