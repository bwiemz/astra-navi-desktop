import { createHash, randomBytes } from "node:crypto";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import type { Socket as NetSocket } from "node:net";
import { withoutSecrets } from "./secrets.ts";
import {
  clampUnitWeight,
  createDefaultVmcBridgeConfig,
  validateLoopbackHost,
  validateLoopbackPort,
  validateLoopbackWsUrl,
  validateVmcAvatarFrame,
  validateVmcBridgeConfig,
  VMC_BRIDGE_CHANNELS,
  VMC_VOWEL_KEYS,
  type VmcAvatarFrame,
  type VmcBoneEuler,
  type VmcBridgeConfig,
  type VmcBridgeConfigPatch,
  type VmcBridgeSendResult,
  type VmcBridgeStatusView,
  type VmcQuaternion,
} from "../shared/vmcBridgeIpc.ts";

/**
 * Loopback-Only VMC (UDP OSC 1.0) & VTube Studio WebSocket Bridge (`A-8`).
 *
 * Security & safety invariants (fail-closed):
 * 1. Opt-in by default (`enabled: false`): opens zero UDP/TCP handles until explicitly enabled.
 * 2. Strict loopback-only enforcement: accepts ONLY exact `127.0.0.1`, `::1`, or `localhost`
 *    (pinned directly to `127.0.0.1` without DNS lookups). Rejects `0.0.0.0`, `::`, LAN IPs,
 *    IPv4-mapped IPv6 addresses, link-local, public IPs, and arbitrary hostnames fail-closed.
 * 3. Secret hygiene: VTube Studio authentication tokens are stored only in private memory,
 *    NEVER logged, NEVER returned in `VmcBridgeStatusView`, and redacted from all error strings.
 * 4. `handsOff` hard stop: `setHandsOff(true)` immediately blocks subsequent emission,
 *    best-effort sends a neutral/zeroed pose frame before teardown, closes all active UDP and
 *    WebSocket handles cleanly, and clears `enabled` so explicit re-enable is required after
 *    `setHandsOff(false)`.
 */

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const VTS_API_NAME = "VTubeStudioPublicAPI" as const;
const VTS_API_VERSION = "1.0" as const;
const VTS_DEFAULT_CONNECT_TIMEOUT_MS = 3_000;
const VTS_DEFAULT_RPC_TIMEOUT_MS = 3_000;
const VTS_MAX_INCOMING_FRAME_BYTES = 256 * 1024;
const NEUTRAL_STOP_TIMEOUT_MS = 25;
const RAD_TO_DEG = 180 / Math.PI;
const VTS_MAX_FACE_ANGLE_DEG = 30;
const OSC_IMMEDIATE_TIMETAG = 1n;

/** Hardened VMC OSC protocol limits (`EM-8`). */
export const MAX_OSC_PACKET_BYTES = 4096 as const;
export const MAX_OSC_BUNDLE_DEPTH = 2 as const;
export const MAX_OSC_BUNDLE_ITEMS = 64 as const;
export const MAX_OSC_STRING_BYTES = 256 as const;
export const MAX_OSC_ARGS_PER_MESSAGE = 16 as const;
export const VMC_INBOUND_MAX_RATE_HZ = 120 as const;

/** Strictly allowlisted `/VMC/Ext/*` OSC address patterns and expected argument tags (`EM-8`). */
export const VMC_EXT_ADDRESS_ALLOWLIST: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "/VMC/Ext/Bone/Pos": ["sfffffff"],
  "/VMC/Ext/Root/Pos": ["sfffffff"],
  "/VMC/Ext/Blend/Val": ["sf"],
  "/VMC/Ext/Blend/Apply": [""],
  "/VMC/Ext/T": ["f"],
  "/VMC/Ext/OK": ["i", "iii"],
  "/VMC/Ext/Hmd/Pos": ["sfffffff"],
  "/VMC/Ext/Con/Pos": ["sfffffff"],
  "/VMC/Ext/Tra/Pos": ["sfffffff"],
  "/VMC/Ext/Cam": ["sffffffff"],
});

const VMC_SAFE_IDENTIFIER_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const VMC_FORBIDDEN_IDENTIFIERS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

// =========================================================================
// Pure-TS OSC 1.0 Encoder & Decoder (Zero External Dependencies)
// =========================================================================

export type OscArg =
  | { type: "s"; value: string }
  | { type: "f"; value: number }
  | { type: "i"; value: number }
  | { type: "b"; value: Uint8Array };

export interface OscMessage {
  kind: "message";
  address: string;
  args: OscArg[];
}

export interface OscBundle {
  kind: "bundle";
  timetag: bigint;
  elements: OscPacket[];
}

export type OscPacket = OscMessage | OscBundle;

/** Encodes a null-terminated, 4-byte aligned OSC 1.0 string. */
export function encodeOscString(value: string): Buffer {
  if (value.includes("\0")) {
    throw new Error("OSC string must not contain embedded NUL bytes.");
  }
  const utf8 = Buffer.from(value, "utf8");
  const paddedLen = (utf8.byteLength + 4) & ~3;
  const out = Buffer.alloc(paddedLen); // zero-filled
  utf8.copy(out, 0);
  return out;
}

/** Encodes a single OSC 1.0 message (`address`, `,typeTags`, big-endian arguments). */
export function encodeOscMessage(address: string, args: readonly OscArg[] = []): Buffer {
  if (!address.startsWith("/") || address.includes("\0")) {
    throw new Error(`Invalid OSC address "${address}": must start with "/" and contain no NUL.`);
  }
  let typeTag = ",";
  const argBuffers: Buffer[] = [];

  for (const arg of args) {
    switch (arg.type) {
      case "s": {
        typeTag += "s";
        argBuffers.push(encodeOscString(arg.value));
        break;
      }
      case "f": {
        typeTag += "f";
        const buf = Buffer.allocUnsafe(4);
        buf.writeFloatBE(Number.isFinite(arg.value) ? arg.value : 0, 0);
        argBuffers.push(buf);
        break;
      }
      case "i": {
        typeTag += "i";
        const buf = Buffer.allocUnsafe(4);
        const clamped = Number.isFinite(arg.value)
          ? Math.max(-2147483648, Math.min(2147483647, Math.trunc(arg.value)))
          : 0;
        buf.writeInt32BE(clamped, 0);
        argBuffers.push(buf);
        break;
      }
      case "b": {
        typeTag += "b";
        const sizeBuf = Buffer.allocUnsafe(4);
        sizeBuf.writeInt32BE(arg.value.byteLength, 0);
        const paddedLen = (arg.value.byteLength + 3) & ~3;
        const dataBuf = Buffer.alloc(paddedLen);
        dataBuf.set(arg.value, 0);
        argBuffers.push(sizeBuf, dataBuf);
        break;
      }
    }
  }

  return Buffer.concat([encodeOscString(address), encodeOscString(typeTag), ...argBuffers]);
}

/** Wraps one or more encoded OSC packets in an OSC 1.0 `#bundle`. */
export function encodeOscBundle(
  elements: readonly Buffer[],
  timetag: bigint = OSC_IMMEDIATE_TIMETAG,
): Buffer {
  const header = encodeOscString("#bundle");
  const timeBuf = Buffer.allocUnsafe(8);
  timeBuf.writeBigUInt64BE(timetag, 0);
  const parts: Buffer[] = [header, timeBuf];
  for (const element of elements) {
    if (element.byteLength === 0 || element.byteLength % 4 !== 0) {
      throw new Error(
        `Invalid OSC bundle element length (${element.byteLength}): must be a non-zero multiple of 4.`,
      );
    }
    const lenBuf = Buffer.allocUnsafe(4);
    lenBuf.writeInt32BE(element.byteLength, 0);
    parts.push(lenBuf, element);
  }
  return Buffer.concat(parts);
}

export interface DecodeOscOptions {
  /** Maximum packet size cap in bytes (default `4096`). */
  maxPacketBytes?: number;
  /** Maximum OSC `#bundle` nesting depth (default `2`). */
  maxBundleDepth?: number;
  /** Maximum total items/messages across packet/bundle tree (default `64`). */
  maxItems?: number;
  /** When `true`, strictly enforces `/VMC/Ext/*` allowlist + exact argument schema. */
  allowlistVmcOnly?: boolean;
}

export type SafeVmcOscDecodeResult =
  | { ok: true; packet: OscPacket; messages: OscMessage[] }
  | {
      ok: false;
      code:
        | "PACKET_TOO_LARGE"
        | "MALFORMED_LENGTH"
        | "MALFORMED_PADDING"
        | "BUNDLE_DEPTH_EXCEEDED"
        | "BUNDLE_ITEMS_EXCEEDED"
        | "NON_FINITE_FLOAT"
        | "OVERSIZED_STRING"
        | "DISALLOWED_ADDRESS"
        | "INVALID_VMC_SCHEMA"
        | "PARSE_ERROR";
      reason: string;
    };

function hasOscControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function readOscString(buf: Buffer, offset: number): { value: string; nextOffset: number } {
  let nulIdx = -1;
  const maxScan = Math.min(buf.byteLength, offset + MAX_OSC_STRING_BYTES + 1);
  for (let i = offset; i < maxScan; i += 1) {
    if (buf[i] === 0) {
      nulIdx = i;
      break;
    }
  }
  if (nulIdx < 0) {
    if (offset + MAX_OSC_STRING_BYTES < buf.byteLength) {
      throw new Error(`Oversized OSC string (exceeds ${MAX_OSC_STRING_BYTES} bytes).`);
    }
    throw new Error("Unterminated OSC string (missing NUL terminator).");
  }
  const strBytes = nulIdx - offset;
  if (strBytes > MAX_OSC_STRING_BYTES) {
    throw new Error(`Oversized OSC string (${strBytes} > ${MAX_OSC_STRING_BYTES} bytes).`);
  }
  const lenWithNul = strBytes + 1;
  const paddedLen = (lenWithNul + 3) & ~3;
  const nextOffset = offset + paddedLen;
  if (nextOffset > buf.byteLength) {
    throw new Error("Truncated OSC string padding.");
  }
  // Strictly require every trailing alignment pad byte after NUL to be 0x00.
  for (let p = nulIdx + 1; p < nextOffset; p += 1) {
    if (buf[p] !== 0) {
      throw new Error("Malformed OSC string padding (non-zero pad byte).");
    }
  }
  const value = buf.subarray(offset, nulIdx).toString("utf8");
  if (hasOscControlChars(value)) {
    throw new Error("OSC string contains forbidden control characters.");
  }
  return { value, nextOffset };
}

/** Validates a decoded OSC message against the strict `/VMC/Ext/*` allowlist & finite-float rules. */
export function validateVmcOscMessage(msg: OscMessage): { ok: true } | { ok: false; reason: string } {
  const allowedTagSignatures = VMC_EXT_ADDRESS_ALLOWLIST[msg.address];
  if (!allowedTagSignatures) {
    return {
      ok: false,
      reason: `Disallowed OSC address "${msg.address}": only allowlisted /VMC/Ext/* paths are permitted.`,
    };
  }
  let actualSig = "";
  for (const arg of msg.args) {
    actualSig += arg.type;
    if (arg.type === "f" && !Number.isFinite(arg.value)) {
      return { ok: false, reason: `Non-finite float argument in "${msg.address}".` };
    }
    if (arg.type === "s") {
      if (!VMC_SAFE_IDENTIFIER_RE.test(arg.value) || VMC_FORBIDDEN_IDENTIFIERS.has(arg.value)) {
        return { ok: false, reason: `Invalid VMC identifier "${arg.value}" in "${msg.address}".` };
      }
    }
  }
  if (!allowedTagSignatures.includes(actualSig)) {
    return {
      ok: false,
      reason: `Invalid VMC argument signature "${actualSig}" for "${msg.address}".`,
    };
  }
  return { ok: true };
}

function decodeOscPacketInternal(
  buf: Buffer,
  depth: number,
  maxDepth: number,
  maxItems: number,
  allowlistVmcOnly: boolean,
  counter: { items: number },
): OscPacket {
  if (depth > maxDepth) {
    throw new Error(`OSC bundle nesting depth exceeded (max ${maxDepth}).`);
  }
  if (buf.byteLength < 4 || buf.byteLength % 4 !== 0) {
    throw new Error(`Invalid OSC packet length (${buf.byteLength}).`);
  }
  const first = readOscString(buf, 0);
  if (first.value === "#bundle") {
    if (depth >= maxDepth) {
      throw new Error(`OSC bundle nesting depth exceeded (max ${maxDepth}).`);
    }
    if (first.nextOffset + 8 > buf.byteLength) {
      throw new Error("Truncated OSC #bundle timetag.");
    }
    const timetag = buf.readBigUInt64BE(first.nextOffset);
    let offset = first.nextOffset + 8;
    const elements: OscPacket[] = [];
    while (offset < buf.byteLength) {
      if (offset + 4 > buf.byteLength) {
        throw new Error("Truncated OSC #bundle element length.");
      }
      const size = buf.readInt32BE(offset);
      offset += 4;
      if (size <= 0 || size % 4 !== 0 || offset + size > buf.byteLength) {
        throw new Error(`Invalid OSC #bundle element size (${size}).`);
      }
      counter.items += 1;
      if (counter.items > maxItems) {
        throw new Error(`OSC bundle item count exceeded (max ${maxItems}).`);
      }
      elements.push(
        decodeOscPacketInternal(
          buf.subarray(offset, offset + size),
          depth + 1,
          maxDepth,
          maxItems,
          allowlistVmcOnly,
          counter,
        ),
      );
      offset += size;
    }
    return { kind: "bundle", timetag, elements };
  }

  if (!first.value.startsWith("/") || first.value.length > 128) {
    throw new Error(`Invalid OSC message address "${first.value}".`);
  }
  const typeTagRes = readOscString(buf, first.nextOffset);
  if (!typeTagRes.value.startsWith(",")) {
    throw new Error(`Invalid OSC type tag string "${typeTagRes.value}".`);
  }
  if (typeTagRes.value.length - 1 > MAX_OSC_ARGS_PER_MESSAGE) {
    throw new Error(`OSC argument count exceeded (max ${MAX_OSC_ARGS_PER_MESSAGE}).`);
  }
  let offset = typeTagRes.nextOffset;
  const args: OscArg[] = [];

  for (let i = 1; i < typeTagRes.value.length; i += 1) {
    const tag = typeTagRes.value[i];
    switch (tag) {
      case "s": {
        const str = readOscString(buf, offset);
        args.push({ type: "s", value: str.value });
        offset = str.nextOffset;
        break;
      }
      case "f": {
        if (offset + 4 > buf.byteLength) throw new Error("Truncated OSC float32 argument.");
        const f = buf.readFloatBE(offset);
        if (!Number.isFinite(f)) {
          throw new Error("Non-finite OSC float32 argument (NaN or Infinity rejected).");
        }
        args.push({ type: "f", value: f });
        offset += 4;
        break;
      }
      case "i": {
        if (offset + 4 > buf.byteLength) throw new Error("Truncated OSC int32 argument.");
        args.push({ type: "i", value: buf.readInt32BE(offset) });
        offset += 4;
        break;
      }
      case "b": {
        if (offset + 4 > buf.byteLength) throw new Error("Truncated OSC blob size.");
        const size = buf.readInt32BE(offset);
        offset += 4;
        if (size < 0 || size > MAX_OSC_PACKET_BYTES) {
          throw new Error("Invalid OSC blob size.");
        }
        const padded = (size + 3) & ~3;
        if (offset + padded > buf.byteLength) {
          throw new Error("Truncated OSC blob payload.");
        }
        for (let p = offset + size; p < offset + padded; p += 1) {
          if (buf[p] !== 0) {
            throw new Error("Malformed OSC blob padding (non-zero pad byte).");
          }
        }
        args.push({ type: "b", value: new Uint8Array(buf.subarray(offset, offset + size)) });
        offset += padded;
        break;
      }
      default:
        throw new Error(`Unsupported OSC type tag "${String(tag)}".`);
    }
  }

  if (offset !== buf.byteLength) {
    throw new Error("Malformed OSC message: trailing unconsumed bytes.");
  }

  const msg: OscMessage = { kind: "message", address: first.value, args };
  if (allowlistVmcOnly) {
    const check = validateVmcOscMessage(msg);
    if (!check.ok) {
      throw new Error(check.reason);
    }
  }
  return msg;
}

/**
 * Decodes an OSC 1.0 message or `#bundle` packet from wire bytes (`EM-8` hardened):
 * - Enforces packet size cap `<= 4096 B`
 * - Enforces `#bundle` nesting depth `<= 2` and `<= 64` total items
 * - Rejects `NaN` / `±Infinity` float32s, oversized strings, malformed non-zero padding,
 *   and trailing unconsumed bytes
 * - Optional `allowlistVmcOnly: true` enforces strict `/VMC/Ext/*` address & schema allowlist.
 */
export function decodeOscPacket(
  buf: Buffer,
  depthOrOptions: number | DecodeOscOptions = 0,
): OscPacket {
  const opts: DecodeOscOptions =
    typeof depthOrOptions === "number" ? {} : (depthOrOptions ?? {});
  const startDepth = typeof depthOrOptions === "number" ? depthOrOptions : 0;
  const maxPacketBytes = Math.min(
    MAX_OSC_PACKET_BYTES,
    Math.max(4, Math.trunc(opts.maxPacketBytes ?? MAX_OSC_PACKET_BYTES)),
  );
  const maxDepth = Math.min(
    MAX_OSC_BUNDLE_DEPTH,
    Math.max(0, Math.trunc(opts.maxBundleDepth ?? MAX_OSC_BUNDLE_DEPTH)),
  );
  const maxItems = Math.min(
    MAX_OSC_BUNDLE_ITEMS,
    Math.max(1, Math.trunc(opts.maxItems ?? MAX_OSC_BUNDLE_ITEMS)),
  );
  if (!Buffer.isBuffer(buf)) {
    throw new Error("OSC packet must be a Buffer.");
  }
  if (buf.byteLength > maxPacketBytes) {
    throw new Error(
      `OSC packet exceeds maximum size cap (${buf.byteLength} > ${maxPacketBytes} bytes).`,
    );
  }
  const counter = { items: 0 };
  return decodeOscPacketInternal(
    buf,
    startDepth,
    maxDepth,
    maxItems,
    opts.allowlistVmcOnly === true,
    counter,
  );
}

function flattenOscMessages(packet: OscPacket, out: OscMessage[] = []): OscMessage[] {
  if (packet.kind === "message") {
    out.push(packet);
  } else {
    for (const el of packet.elements) {
      flattenOscMessages(el, out);
    }
  }
  return out;
}

/**
 * Total, non-throwing VMC OSC packet decoder enforcing ALL `EM-8` invariants:
 * `<= 4096 B`, bundle depth `<= 2`, `<= 64` items, strict `/VMC/Ext/*` allowlist,
 * finite floats only, and strict zero-byte alignment padding.
 */
export function safeDecodeVmcOscPacket(buf: Buffer): SafeVmcOscDecodeResult {
  if (!Buffer.isBuffer(buf)) {
    return { ok: false, code: "PARSE_ERROR", reason: "OSC packet must be a Buffer." };
  }
  if (buf.byteLength > MAX_OSC_PACKET_BYTES) {
    return {
      ok: false,
      code: "PACKET_TOO_LARGE",
      reason: `OSC packet exceeds ${MAX_OSC_PACKET_BYTES} byte cap (${buf.byteLength} bytes).`,
    };
  }
  try {
    const packet = decodeOscPacket(buf, {
      maxPacketBytes: MAX_OSC_PACKET_BYTES,
      maxBundleDepth: MAX_OSC_BUNDLE_DEPTH,
      maxItems: MAX_OSC_BUNDLE_ITEMS,
      allowlistVmcOnly: true,
    });
    return { ok: true, packet, messages: flattenOscMessages(packet) };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    let code: Extract<SafeVmcOscDecodeResult, { ok: false }>["code"] = "PARSE_ERROR";
    if (/exceeds maximum size/i.test(reason)) code = "PACKET_TOO_LARGE";
    else if (/padding/i.test(reason)) code = "MALFORMED_PADDING";
    else if (/nesting depth/i.test(reason)) code = "BUNDLE_DEPTH_EXCEEDED";
    else if (/item count/i.test(reason)) code = "BUNDLE_ITEMS_EXCEEDED";
    else if (/Non-finite/i.test(reason)) code = "NON_FINITE_FLOAT";
    else if (/Oversized OSC string/i.test(reason)) code = "OVERSIZED_STRING";
    else if (/Disallowed OSC address/i.test(reason)) code = "DISALLOWED_ADDRESS";
    else if (/Invalid VMC/i.test(reason)) code = "INVALID_VMC_SCHEMA";
    else if (/Invalid OSC packet length/i.test(reason)) code = "MALFORMED_LENGTH";
    return { ok: false, code, reason };
  }
}

// =========================================================================
// VMC Pose / Blendshape Encoding Helpers
// =========================================================================

/**
 * Converts Euler yaw (Y), pitch (X), roll (Z) in radians into a normalized unit quaternion
 * (`{ x, y, z, w }`) matching Unity/VMC intrinsic YXZ bone rotation order.
 */
export function eulerToQuaternion(euler: VmcBoneEuler): VmcQuaternion {
  const hy = (Number.isFinite(euler.yaw) ? euler.yaw : 0) * 0.5;
  const hp = (Number.isFinite(euler.pitch) ? euler.pitch : 0) * 0.5;
  const hr = (Number.isFinite(euler.roll) ? euler.roll : 0) * 0.5;

  const cy = Math.cos(hy);
  const sy = Math.sin(hy);
  const cp = Math.cos(hp);
  const sp = Math.sin(hp);
  const cr = Math.cos(hr);
  const sr = Math.sin(hr);

  const x = cy * sp * cr + sy * cp * sr;
  const y = sy * cp * cr - cy * sp * sr;
  const z = cy * cp * sr - sy * sp * cr;
  const w = cy * cp * cr + sy * sp * sr;

  const len = Math.hypot(x, y, z, w);
  if (!Number.isFinite(len) || len === 0) {
    return { x: 0, y: 0, z: 0, w: 1 };
  }
  return { x: x / len, y: y / len, z: z / len, w: w / len };
}

/** Creates a zeroed/neutral avatar frame used for clean stop & `handsOff` neutralization. */
export function createNeutralVmcFrame(timestampSec = 0): VmcAvatarFrame {
  return {
    timestampSec,
    head: { yaw: 0, pitch: 0, roll: 0 },
    neck: { yaw: 0, pitch: 0, roll: 0 },
    headPosition: { x: 0, y: 0, z: 0 },
    neckPosition: { x: 0, y: 0, z: 0 },
    blink: 0,
    blinkLeft: 0,
    blinkRight: 0,
    visemes: { A: 0, I: 0, U: 0, E: 0, O: 0 },
  };
}

/** Encodes a `VmcAvatarFrame` as a complete VMC Protocol OSC `#bundle`. */
export function buildVmcFrameBundle(
  frame: VmcAvatarFrame,
  fallbackTimestampSec = performance.now() / 1000,
): Buffer {
  const messages: Buffer[] = [];

  if (frame.head) {
    const q = eulerToQuaternion(frame.head);
    const p = frame.headPosition ?? { x: 0, y: 0, z: 0 };
    messages.push(
      encodeOscMessage("/VMC/Ext/Bone/Pos", [
        { type: "s", value: "Head" },
        { type: "f", value: p.x },
        { type: "f", value: p.y },
        { type: "f", value: p.z },
        { type: "f", value: q.x },
        { type: "f", value: q.y },
        { type: "f", value: q.z },
        { type: "f", value: q.w },
      ]),
    );
  }

  if (frame.neck) {
    const q = eulerToQuaternion(frame.neck);
    const p = frame.neckPosition ?? { x: 0, y: 0, z: 0 };
    messages.push(
      encodeOscMessage("/VMC/Ext/Bone/Pos", [
        { type: "s", value: "Neck" },
        { type: "f", value: p.x },
        { type: "f", value: p.y },
        { type: "f", value: p.z },
        { type: "f", value: q.x },
        { type: "f", value: q.y },
        { type: "f", value: q.z },
        { type: "f", value: q.w },
      ]),
    );
  }

  let hasBlend = false;
  const pushBlend = (name: string, weight: number): void => {
    hasBlend = true;
    messages.push(
      encodeOscMessage("/VMC/Ext/Blend/Val", [
        { type: "s", value: name },
        { type: "f", value: clampUnitWeight(weight) },
      ]),
    );
  };

  if (frame.blink !== undefined) pushBlend("Blink", frame.blink);
  if (frame.blinkLeft !== undefined) pushBlend("Blink_L", frame.blinkLeft);
  if (frame.blinkRight !== undefined) pushBlend("Blink_R", frame.blinkRight);

  if (frame.visemes) {
    for (const vowel of VMC_VOWEL_KEYS) {
      const w = frame.visemes[vowel];
      if (w !== undefined) {
        pushBlend(vowel, w);
      }
    }
  }

  if (frame.expressions) {
    for (const [name, weight] of Object.entries(frame.expressions)) {
      pushBlend(name, weight);
    }
  }

  if (hasBlend) {
    messages.push(encodeOscMessage("/VMC/Ext/Blend/Apply", []));
  }

  const ts =
    frame.timestampSec !== undefined && Number.isFinite(frame.timestampSec)
      ? Math.max(0, frame.timestampSec)
      : Math.max(0, fallbackTimestampSec);
  messages.push(encodeOscMessage("/VMC/Ext/T", [{ type: "f", value: ts }]));

  return encodeOscBundle(messages);
}

// =========================================================================
// VTube Studio Parameter Mapping & Built-in RFC 6455 Loopback WS Client
// =========================================================================

export interface VtsParameterValue {
  id: string;
  value: number;
}

function clampRange(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return 0;
  if (val < min) return min;
  if (val > max) return max;
  return val;
}

/** Maps a `VmcAvatarFrame` into VTube Studio `InjectParameterDataRequest` parameter values. */
export function buildVtsParameterValues(frame: VmcAvatarFrame): VtsParameterValue[] {
  const params: VtsParameterValue[] = [];
  const seen = new Set<string>();
  const addParam = (id: string, value: number): void => {
    if (seen.has(id)) return;
    seen.add(id);
    params.push({ id, value });
  };

  if (frame.head) {
    addParam("FaceAngleX", clampRange(frame.head.yaw * RAD_TO_DEG, -VTS_MAX_FACE_ANGLE_DEG, VTS_MAX_FACE_ANGLE_DEG));
    addParam("FaceAngleY", clampRange(frame.head.pitch * RAD_TO_DEG, -VTS_MAX_FACE_ANGLE_DEG, VTS_MAX_FACE_ANGLE_DEG));
    addParam("FaceAngleZ", clampRange(frame.head.roll * RAD_TO_DEG, -VTS_MAX_FACE_ANGLE_DEG, VTS_MAX_FACE_ANGLE_DEG));
  }

  if (frame.blink !== undefined || frame.blinkLeft !== undefined) {
    const leftBlink = clampUnitWeight(frame.blinkLeft ?? frame.blink ?? 0);
    addParam("EyeOpenLeft", Number((1 - leftBlink).toFixed(4)));
  }
  if (frame.blink !== undefined || frame.blinkRight !== undefined) {
    const rightBlink = clampUnitWeight(frame.blinkRight ?? frame.blink ?? 0);
    addParam("EyeOpenRight", Number((1 - rightBlink).toFixed(4)));
  }

  if (frame.visemes) {
    let maxVowel = 0;
    for (const vowel of VMC_VOWEL_KEYS) {
      const w = frame.visemes[vowel];
      if (w !== undefined) {
        const clamped = clampUnitWeight(w);
        if (clamped > maxVowel) maxVowel = clamped;
        addParam(`Voice${vowel}`, clamped);
      }
    }
    addParam("MouthOpen", maxVowel);
  }

  if (frame.expressions) {
    for (const [name, weight] of Object.entries(frame.expressions)) {
      addParam(name, clampUnitWeight(weight));
    }
  }

  return params;
}

function encodeMaskedClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.byteLength;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(6);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(8);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.allocUnsafe(14);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
  }
  return Buffer.concat([header, masked]);
}

interface ParsedWsFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
}

function parseUnmaskedServerFrames(
  buf: Buffer,
  maxFrameBytes: number,
): { ok: true; frames: ParsedWsFrame[]; rest: Buffer } | { ok: false; error: string } {
  const frames: ParsedWsFrame[] = [];
  let offset = 0;
  while (buf.byteLength - offset >= 2) {
    const b0 = buf[offset] ?? 0;
    const b1 = buf[offset + 1] ?? 0;
    const fin = (b0 & 0x80) !== 0;
    if ((b0 & 0x70) !== 0) {
      return { ok: false, error: "WebSocket server sent unsupported RSV bits." };
    }
    const opcode = b0 & 0x0f;
    const isControl = (opcode & 0x08) !== 0;
    if (isControl && !fin) {
      return { ok: false, error: "WebSocket control frame must not be fragmented." };
    }
    if ((b1 & 0x80) !== 0) {
      return { ok: false, error: "WebSocket server frame must not be masked." };
    }
    let len = b1 & 0x7f;
    let headerLen = 2;
    if (len === 126) {
      if (buf.byteLength - offset < 4) break;
      len = buf.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (len === 127) {
      if (buf.byteLength - offset < 10) break;
      const bigLen = buf.readBigUInt64BE(offset + 2);
      if (bigLen > BigInt(maxFrameBytes)) {
        return { ok: false, error: `WebSocket incoming frame exceeds ${maxFrameBytes} byte cap.` };
      }
      len = Number(bigLen);
      headerLen = 10;
    }
    if (isControl && len > 125) {
      return { ok: false, error: "WebSocket control frame exceeds 125 bytes." };
    }
    if (len > maxFrameBytes) {
      return { ok: false, error: `WebSocket incoming frame (${len} bytes) exceeds cap.` };
    }
    if (buf.byteLength - offset < headerLen + len) break;
    const payload = Buffer.from(buf.subarray(offset + headerLen, offset + headerLen + len));
    frames.push({ fin, opcode, payload });
    offset += headerLen + len;
  }
  return { ok: true, frames, rest: buf.subarray(offset) };
}

interface VtsEnvelope {
  apiName?: string;
  apiVersion?: string;
  requestID?: string;
  messageType?: string;
  data?: Record<string, unknown>;
}

interface PendingRpc {
  resolve: (msg: VtsEnvelope) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface VtsLoopbackClientOptions {
  url: string;
  pluginName: string;
  pluginDeveloper: string;
  authToken?: string;
  connectTimeoutMs?: number;
  rpcTimeoutMs?: number;
}

/**
 * Pure-Node RFC 6455 loopback-only WebSocket client for the VTube Studio Public API.
 * Strictly binds to pinned loopback IP (`127.0.0.1` or `::1`) with zero external deps
 * and never logs or exposes its authentication token.
 */
export class VtsLoopbackClient {
  private readonly url: string;
  private readonly resolvedAddress: "127.0.0.1" | "::1";
  private readonly family: 4 | 6;
  private readonly port: number;
  private readonly path: string;
  private readonly hostHeader: string;
  private readonly pluginName: string;
  private readonly pluginDeveloper: string;
  private readonly connectTimeoutMs: number;
  private readonly rpcTimeoutMs: number;

  #authToken: string | null;
  private socket: NetSocket | null = null;
  private connected = false;
  private authenticated = false;
  private pendingBuf: Buffer = Buffer.alloc(0);
  private fragOpcode: number | null = null;
  private fragChunks: Buffer[] = [];
  private fragBytes = 0;
  private reqCounter = 0;
  private readonly pendingRpcs = new Map<string, PendingRpc>();

  constructor(options: VtsLoopbackClientOptions) {
    const validated = validateLoopbackWsUrl(options.url);
    if (!validated.ok) {
      throw new Error(validated.reason);
    }
    this.url = validated.normalizedUrl;
    this.resolvedAddress = validated.resolvedAddress;
    this.family = validated.family;
    this.port = validated.port;
    this.path = validated.path;
    const hostDisplay = validated.host === "::1" ? "[::1]" : validated.host;
    this.hostHeader = `${hostDisplay}:${validated.port}`;
    this.pluginName = options.pluginName;
    this.pluginDeveloper = options.pluginDeveloper;
    this.#authToken = options.authToken?.trim() || null;
    this.connectTimeoutMs = options.connectTimeoutMs ?? VTS_DEFAULT_CONNECT_TIMEOUT_MS;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? VTS_DEFAULT_RPC_TIMEOUT_MS;
  }

  get isConnected(): boolean {
    return this.connected && this.socket !== null && !this.socket.destroyed;
  }

  get isAuthenticated(): boolean {
    return this.isConnected && this.authenticated;
  }

  get hasAuthToken(): boolean {
    return this.#authToken !== null && this.#authToken.length > 0;
  }

  get normalizedUrl(): string {
    return this.url;
  }

  /** Scrubs secrets AND the live VTS auth token from any diagnostic/error string. */
  redactError(message: string): string {
    let clean = message;
    if (this.#authToken) {
      clean = clean.split(this.#authToken).join("[redacted-vts-token]");
    }
    return withoutSecrets(clean);
  }

  async connect(): Promise<void> {
    if (this.isConnected) return;
    await this.close();

    const wsKey = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1")
      .update(`${wsKey}${WS_MAGIC_GUID}`, "ascii")
      .digest("base64");

    await new Promise<void>((resolveConn, rejectConn) => {
      let settled = false;
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) rejectConn(new Error(this.redactError(err.message)));
        else resolveConn();
      };

      const req: ClientRequest = httpRequest({
        host: this.resolvedAddress,
        port: this.port,
        family: this.family,
        path: this.path,
        method: "GET",
        headers: {
          Host: this.hostHeader,
          Upgrade: "websocket",
          Connection: "Upgrade",
          "Sec-WebSocket-Key": wsKey,
          "Sec-WebSocket-Version": "13",
        },
      });

      const timer = setTimeout(() => {
        req.destroy(new Error(`VTube Studio WebSocket handshake timed out after ${this.connectTimeoutMs}ms.`));
      }, this.connectTimeoutMs);
      timer.unref();

      req.on("upgrade", (res: IncomingMessage, socket: NetSocket, head: Buffer) => {
        if (res.statusCode !== 101) {
          socket.destroy();
          finish(new Error(`Unexpected VTube Studio upgrade status ${String(res.statusCode)}.`));
          return;
        }
        const upgradeHdr = String(res.headers["upgrade"] ?? "").toLowerCase();
        const acceptHdr = String(res.headers["sec-websocket-accept"] ?? "").trim();
        if (upgradeHdr !== "websocket" || acceptHdr !== expectedAccept) {
          socket.destroy();
          finish(new Error("Invalid RFC 6455 Sec-WebSocket-Accept from VTube Studio server."));
          return;
        }
        this.attachSocket(socket, head);
        finish();
      });

      req.on("response", (res: IncomingMessage) => {
        // Never follow redirects or accept non-101 HTTP responses.
        res.resume();
        req.destroy();
        finish(new Error(`VTube Studio server rejected WebSocket upgrade (HTTP ${String(res.statusCode)}).`));
      });

      req.on("error", (err) => {
        finish(err);
      });

      req.end();
    });
  }

  private attachSocket(socket: NetSocket, head: Buffer): void {
    this.socket = socket;
    this.connected = true;
    this.authenticated = false;
    this.pendingBuf = Buffer.alloc(0);
    this.fragOpcode = null;
    this.fragChunks = [];
    this.fragBytes = 0;

    socket.on("data", (chunk: Buffer) => this.ingestData(chunk));
    socket.on("error", (err) => {
      this.teardownSocket(this.redactError(err.message));
    });
    socket.on("close", () => {
      this.teardownSocket("VTube Studio WebSocket closed.");
    });

    if (head.byteLength > 0) {
      this.ingestData(head);
    }
  }

  private ingestData(chunk: Buffer): void {
    this.pendingBuf =
      this.pendingBuf.byteLength === 0 ? chunk : Buffer.concat([this.pendingBuf, chunk]);
    if (this.pendingBuf.byteLength > VTS_MAX_INCOMING_FRAME_BYTES * 2) {
      this.teardownSocket("VTube Studio WebSocket buffer exceeded limit.");
      return;
    }

    const parsed = parseUnmaskedServerFrames(this.pendingBuf, VTS_MAX_INCOMING_FRAME_BYTES);
    if (!parsed.ok) {
      this.teardownSocket(parsed.error);
      return;
    }
    this.pendingBuf = parsed.rest;

    for (const frame of parsed.frames) {
      if (frame.opcode === 0x8) {
        // Close control frame
        if (this.socket && !this.socket.destroyed) {
          try {
            this.socket.write(encodeMaskedClientFrame(0x8, Buffer.alloc(0)));
          } catch {
            // Ignore write errors during remote close.
          }
        }
        this.teardownSocket("VTube Studio server closed connection.");
        return;
      }
      if (frame.opcode === 0x9) {
        // Ping -> reply Pong
        if (this.socket && !this.socket.destroyed) {
          try {
            this.socket.write(encodeMaskedClientFrame(0x0a, frame.payload));
          } catch {
            // Ignore write failure.
          }
        }
        continue;
      }
      if (frame.opcode === 0x0a) {
        continue;
      }

      if (frame.opcode === 0x1 || frame.opcode === 0x2) {
        if (this.fragOpcode !== null) {
          this.teardownSocket("Unexpected new WebSocket data frame during fragmented message.");
          return;
        }
        if (frame.fin) {
          if (frame.opcode === 0x1) {
            this.handleTextMessage(frame.payload.toString("utf8"));
          }
        } else {
          this.fragOpcode = frame.opcode;
          this.fragChunks = [frame.payload];
          this.fragBytes = frame.payload.byteLength;
        }
      } else if (frame.opcode === 0x0) {
        if (this.fragOpcode === null) {
          this.teardownSocket("Unexpected WebSocket continuation frame.");
          return;
        }
        this.fragBytes += frame.payload.byteLength;
        if (this.fragBytes > VTS_MAX_INCOMING_FRAME_BYTES) {
          this.teardownSocket("Fragmented WebSocket message exceeded size limit.");
          return;
        }
        this.fragChunks.push(frame.payload);
        if (frame.fin) {
          const op = this.fragOpcode;
          const combined = Buffer.concat(this.fragChunks);
          this.fragOpcode = null;
          this.fragChunks = [];
          this.fragBytes = 0;
          if (op === 0x1) {
            this.handleTextMessage(combined.toString("utf8"));
          }
        }
      }
    }
  }

  private handleTextMessage(rawText: string): void {
    let msg: VtsEnvelope;
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      msg = parsed as VtsEnvelope;
    } catch {
      return;
    }
    const reqId = typeof msg.requestID === "string" ? msg.requestID : null;
    if (!reqId) return;
    const waiter = this.pendingRpcs.get(reqId);
    if (!waiter) return;
    this.pendingRpcs.delete(reqId);
    clearTimeout(waiter.timer);
    waiter.resolve(msg);
  }

  private teardownSocket(reason: string): void {
    const sock = this.socket;
    this.socket = null;
    this.connected = false;
    this.authenticated = false;
    this.pendingBuf = Buffer.alloc(0);
    this.fragOpcode = null;
    this.fragChunks = [];
    this.fragBytes = 0;

    if (sock && !sock.destroyed) {
      sock.removeAllListeners();
      sock.destroy();
    }
    const err = new Error(this.redactError(reason));
    for (const [id, pending] of this.pendingRpcs.entries()) {
      this.pendingRpcs.delete(id);
      clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  private sendRpc(
    messageType: string,
    data: Record<string, unknown>,
    timeoutMs: number = this.rpcTimeoutMs,
  ): Promise<VtsEnvelope> {
    if (!this.isConnected || !this.socket) {
      return Promise.reject(new Error("VTube Studio WebSocket is not connected."));
    }
    this.reqCounter += 1;
    const requestID = `astra-vts-${this.reqCounter}`;
    const payload = JSON.stringify({
      apiName: VTS_API_NAME,
      apiVersion: VTS_API_VERSION,
      requestID,
      messageType,
      data,
    });
    const frame = encodeMaskedClientFrame(0x1, Buffer.from(payload, "utf8"));

    return new Promise<VtsEnvelope>((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(requestID);
        rejectRpc(new Error(`VTube Studio "${messageType}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref();

      this.pendingRpcs.set(requestID, {
        resolve: resolveRpc,
        reject: rejectRpc,
        timer,
      });

      try {
        this.socket?.write(frame);
      } catch (err) {
        this.pendingRpcs.delete(requestID);
        clearTimeout(timer);
        rejectRpc(
          new Error(
            this.redactError(err instanceof Error ? err.message : String(err)),
          ),
        );
      }
    });
  }

  /** Requests a new VTube Studio API token and stores it strictly in private memory. */
  async requestAuthenticationToken(): Promise<boolean> {
    const resp = await this.sendRpc("AuthenticationTokenRequest", {
      pluginName: this.pluginName,
      pluginDeveloper: this.pluginDeveloper,
    });
    if (resp.messageType === "APIError") {
      const msg = typeof resp.data?.["message"] === "string" ? resp.data["message"] : "VTS API error";
      throw new Error(this.redactError(`VTube Studio token request rejected: ${msg}`));
    }
    const token =
      typeof resp.data?.["authenticationToken"] === "string"
        ? resp.data["authenticationToken"].trim()
        : "";
    if (!token) {
      throw new Error("VTube Studio AuthenticationTokenResponse did not contain a valid token.");
    }
    this.#authToken = token;
    return true;
  }

  /** Authenticates the active loopback WebSocket session using the private token. */
  async authenticate(): Promise<boolean> {
    if (!this.#authToken) {
      await this.requestAuthenticationToken();
    }
    const token = this.#authToken;
    if (!token) {
      throw new Error("Missing VTube Studio authentication token.");
    }
    const resp = await this.sendRpc("AuthenticationRequest", {
      pluginName: this.pluginName,
      pluginDeveloper: this.pluginDeveloper,
      authenticationToken: token,
    });
    if (resp.messageType === "APIError") {
      const msg = typeof resp.data?.["message"] === "string" ? resp.data["message"] : "VTS API error";
      this.authenticated = false;
      throw new Error(this.redactError(`VTube Studio authentication error: ${msg}`));
    }
    const ok = resp.data?.["authenticated"] === true;
    this.authenticated = ok;
    if (!ok) {
      const reason =
        typeof resp.data?.["reason"] === "string" ? resp.data["reason"] : "authentication denied";
      throw new Error(this.redactError(`VTube Studio authentication failed: ${reason}`));
    }
    return true;
  }

  async connectAndAuthenticate(): Promise<void> {
    await this.connect();
    if (!this.authenticated) {
      await this.authenticate();
    }
  }

  async injectParameters(
    parameterValues: readonly VtsParameterValue[],
    options: { faceFound?: boolean; timeoutMs?: number } = {},
  ): Promise<void> {
    if (!this.isAuthenticated) {
      throw new Error("VTube Studio WebSocket session is not authenticated.");
    }
    const resp = await this.sendRpc(
      "InjectParameterDataRequest",
      {
        faceFound: options.faceFound ?? true,
        mode: "set",
        parameterValues,
      },
      options.timeoutMs ?? this.rpcTimeoutMs,
    );
    if (resp.messageType === "APIError") {
      const msg = typeof resp.data?.["message"] === "string" ? resp.data["message"] : "VTS API error";
      throw new Error(this.redactError(`VTube Studio parameter injection failed: ${msg}`));
    }
  }

  async close(): Promise<void> {
    const sock = this.socket;
    if (sock && !sock.destroyed) {
      try {
        sock.write(encodeMaskedClientFrame(0x8, Buffer.alloc(0)));
      } catch {
        // Ignore write failures while closing.
      }
    }
    this.teardownSocket("VTube Studio WebSocket closed cleanly.");
  }
}

// =========================================================================
// Bi-Directional 127.0.0.1 Loopback VMC OSC Inbound Receiver (`EM-8`)
// =========================================================================

export interface VmcInboundBonePose {
  pos: { x: number; y: number; z: number };
  rot: VmcQuaternion;
}

export interface VmcInboundPoseSnapshot {
  bones: Record<string, VmcInboundBonePose>;
  rootPos: VmcInboundBonePose | null;
  blendshapes: Record<string, number>;
  lastTimestampSec: number | null;
  updatedAtMs: number | null;
}

export interface VmcInboundStats {
  listening: boolean;
  bindHost: "127.0.0.1";
  port: number | null;
  packetsAccepted: number;
  packetsDroppedOversize: number;
  packetsDroppedRateLimit: number;
  packetsDroppedMalformed: number;
  packetsDroppedNonLoopback: number;
  lastTeardownMs: number | null;
}

export interface VmcInboundReceiverOptions {
  /** Strictly `"127.0.0.1"` ONLY — wildcard `0.0.0.0` and non-loopback binds are rejected fail-closed. */
  bindHost?: string;
  /** Port to bind on `127.0.0.1` (`0` picks an ephemeral port, or `1..65535`). */
  port?: number;
  /** Maximum inbound packet rate in Hz (default & hard ceiling `120`). */
  maxRateHz?: number;
  /** Optional clock for deterministic rate-limit testing. */
  now?: () => number;
  /** Listener invoked on every accepted `/VMC/Ext/*` pose update. */
  onPoseUpdate?: (snapshot: VmcInboundPoseSnapshot) => void;
}

/**
 * Sliding-window + token-bucket inbound rate limiter strictly capping packet ingestion
 * at `<= 120 Hz` (`EM-8`). Drops excess packets cleanly in O(1) amortized time.
 */
export class OscInboundRateLimiter {
  private readonly maxPerSecond: number;
  private readonly timestamps: number[] = [];
  private head = 0;

  constructor(maxRateHz: number = VMC_INBOUND_MAX_RATE_HZ) {
    this.maxPerSecond = Math.max(
      1,
      Math.min(VMC_INBOUND_MAX_RATE_HZ, Math.trunc(Number.isFinite(maxRateHz) ? maxRateHz : VMC_INBOUND_MAX_RATE_HZ)),
    );
  }

  get limitHz(): number {
    return this.maxPerSecond;
  }

  /** Returns `true` if the packet is admitted within the `<= 120 Hz` 1-second window, else `false`. */
  allow(nowMs: number): boolean {
    if (!Number.isFinite(nowMs)) return false;
    const cutoff = nowMs - 1000;
    while (this.head < this.timestamps.length && (this.timestamps[this.head] ?? -Infinity) <= cutoff) {
      this.head += 1;
    }
    if (this.head > 256 && this.head * 2 >= this.timestamps.length) {
      this.timestamps.splice(0, this.head);
      this.head = 0;
    }
    const activeCount = this.timestamps.length - this.head;
    if (activeCount >= this.maxPerSecond) {
      return false;
    }
    this.timestamps.push(nowMs);
    return true;
  }

  reset(): void {
    this.timestamps.length = 0;
    this.head = 0;
  }
}

/** Strictly requires exact literal `"127.0.0.1"` for inbound UDP VMC socket binding (`EM-8`). */
export function validateVmcInboundBindHost(rawHost: unknown): { ok: true; host: "127.0.0.1" } | { ok: false; reason: string } {
  if (typeof rawHost !== "string") {
    return { ok: false, reason: "VMC inbound bind host must be a string (127.0.0.1 only)." };
  }
  const trimmed = rawHost.trim();
  if (trimmed !== "127.0.0.1") {
    return {
      ok: false,
      reason: `Refused VMC inbound bind host "${trimmed}": strictly 127.0.0.1 loopback ONLY (0.0.0.0 and non-loopback binds are forbidden).`,
    };
  }
  return { ok: true, host: "127.0.0.1" };
}

function normalizeFiniteQuat(x: number, y: number, z: number, w: number): VmcQuaternion {
  const len = Math.hypot(x, y, z, w);
  if (!Number.isFinite(len) || len < 1e-8) return { x: 0, y: 0, z: 0, w: 1 };
  return { x: x / len, y: y / len, z: z / len, w: w / len };
}

/**
 * Hardened `127.0.0.1`-only inbound VMC OSC UDP receiver (`EM-8`):
 * - Binds strictly to `127.0.0.1` (rejects `0.0.0.0` / non-loopback binds & drops non-127.0.0.1 datagrams)
 * - Enforces `<= 4096 B` packet cap, `<= 120 Hz` rate cap, bundle depth `<= 2`, `<= 64` items,
 *   strict `/VMC/Ext/*` allowlist, and finite floats only
 * - Supports instant `< 50 ms` socket close + pose-state wipe on `handsOff` or vault lock.
 */
export class VmcInboundOscReceiver {
  private readonly bindHost: "127.0.0.1";
  private readonly requestedPort: number;
  private readonly rateLimiter: OscInboundRateLimiter;
  private readonly now: () => number;
  private readonly onPoseUpdate?: (snapshot: VmcInboundPoseSnapshot) => void;

  private socket: UdpSocket | null = null;
  private boundPort: number | null = null;
  private closedOrLocked = false;
  private readonly bones = new Map<string, VmcInboundBonePose>();
  private rootPos: VmcInboundBonePose | null = null;
  private readonly pendingBlends = new Map<string, number>();
  private readonly committedBlends = new Map<string, number>();
  private lastTimestampSec: number | null = null;
  private updatedAtMs: number | null = null;

  private packetsAccepted = 0;
  private packetsDroppedOversize = 0;
  private packetsDroppedRateLimit = 0;
  private packetsDroppedMalformed = 0;
  private packetsDroppedNonLoopback = 0;
  private lastTeardownMs: number | null = null;

  constructor(options: VmcInboundReceiverOptions = {}) {
    const hostCheck = validateVmcInboundBindHost(options.bindHost ?? "127.0.0.1");
    if (!hostCheck.ok) {
      throw new Error(hostCheck.reason);
    }
    const rawPort = options.port ?? 0;
    if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
      throw new Error(`Invalid VMC inbound UDP port "${String(rawPort)}".`);
    }
    this.bindHost = hostCheck.host;
    this.requestedPort = rawPort;
    this.rateLimiter = new OscInboundRateLimiter(options.maxRateHz ?? VMC_INBOUND_MAX_RATE_HZ);
    this.now = options.now ?? (() => Date.now());
    this.onPoseUpdate = options.onPoseUpdate;
  }

  get isListening(): boolean {
    return this.socket !== null && this.boundPort !== null;
  }

  get port(): number | null {
    return this.boundPort;
  }

  getStats(): VmcInboundStats {
    return {
      listening: this.isListening,
      bindHost: this.bindHost,
      port: this.boundPort,
      packetsAccepted: this.packetsAccepted,
      packetsDroppedOversize: this.packetsDroppedOversize,
      packetsDroppedRateLimit: this.packetsDroppedRateLimit,
      packetsDroppedMalformed: this.packetsDroppedMalformed,
      packetsDroppedNonLoopback: this.packetsDroppedNonLoopback,
      lastTeardownMs: this.lastTeardownMs,
    };
  }

  getPoseSnapshot(): VmcInboundPoseSnapshot {
    const bonesObj: Record<string, VmcInboundBonePose> = {};
    for (const [k, v] of this.bones.entries()) {
      bonesObj[k] = { pos: { ...v.pos }, rot: { ...v.rot } };
    }
    const blendsObj: Record<string, number> = {};
    for (const [k, v] of this.committedBlends.entries()) {
      blendsObj[k] = v;
    }
    return {
      bones: bonesObj,
      rootPos: this.rootPos ? { pos: { ...this.rootPos.pos }, rot: { ...this.rootPos.rot } } : null,
      blendshapes: blendsObj,
      lastTimestampSec: this.lastTimestampSec,
      updatedAtMs: this.updatedAtMs,
    };
  }

  clearPoseState(): void {
    this.bones.clear();
    this.rootPos = null;
    this.pendingBlends.clear();
    this.committedBlends.clear();
    this.lastTimestampSec = null;
    this.updatedAtMs = null;
    this.rateLimiter.reset();
  }

  async start(): Promise<number> {
    if (this.socket && this.boundPort !== null) {
      return this.boundPort;
    }
    this.closedOrLocked = false;
    const sock = createSocket("udp4");
    sock.on("message", (msg, rinfo) => {
      this.ingestDatagram(msg, rinfo.address);
    });
    sock.on("error", () => {
      // Isolated socket errors never crash the daemon/main process.
    });

    await new Promise<void>((resolveBind, rejectBind) => {
      const onErr = (err: Error): void => {
        try {
          sock.close();
        } catch {
          // ignore
        }
        rejectBind(err);
      };
      sock.once("error", onErr);
      sock.bind(this.requestedPort, "127.0.0.1", () => {
        sock.off("error", onErr);
        resolveBind();
      });
    });

    this.socket = sock;
    this.boundPort = sock.address().port;
    return this.boundPort;
  }

  /**
   * Processes one raw UDP datagram (also directly callable for deterministic fuzz/rate testing).
   * Enforces loopback source, `<= 4096 B`, `<= 120 Hz`, and `safeDecodeVmcOscPacket()`.
   */
  ingestDatagram(
    msg: Buffer,
    remoteAddress = "127.0.0.1",
    nowMs = this.now(),
  ): { accepted: boolean; reason?: string } {
    if (this.closedOrLocked) {
      return { accepted: false, reason: "RECEIVER_STOPPED" };
    }
    if (remoteAddress !== "127.0.0.1") {
      this.packetsDroppedNonLoopback += 1;
      return { accepted: false, reason: "NON_LOOPBACK_SOURCE" };
    }
    if (!Buffer.isBuffer(msg) || msg.byteLength > MAX_OSC_PACKET_BYTES) {
      this.packetsDroppedOversize += 1;
      return { accepted: false, reason: "PACKET_TOO_LARGE" };
    }
    if (!this.rateLimiter.allow(nowMs)) {
      this.packetsDroppedRateLimit += 1;
      return { accepted: false, reason: "RATE_LIMITED" };
    }

    const decoded = safeDecodeVmcOscPacket(msg);
    if (!decoded.ok) {
      this.packetsDroppedMalformed += 1;
      return { accepted: false, reason: decoded.code };
    }

    for (const m of decoded.messages) {
      if (m.address === "/VMC/Ext/Bone/Pos") {
        const boneName = (m.args[0] as { type: "s"; value: string }).value;
        const px = (m.args[1] as { type: "f"; value: number }).value;
        const py = (m.args[2] as { type: "f"; value: number }).value;
        const pz = (m.args[3] as { type: "f"; value: number }).value;
        const qx = (m.args[4] as { type: "f"; value: number }).value;
        const qy = (m.args[5] as { type: "f"; value: number }).value;
        const qz = (m.args[6] as { type: "f"; value: number }).value;
        const qw = (m.args[7] as { type: "f"; value: number }).value;
        if (this.bones.size < 128 || this.bones.has(boneName)) {
          this.bones.set(boneName, {
            pos: { x: px, y: py, z: pz },
            rot: normalizeFiniteQuat(qx, qy, qz, qw),
          });
        }
      } else if (m.address === "/VMC/Ext/Root/Pos") {
        const px = (m.args[1] as { type: "f"; value: number }).value;
        const py = (m.args[2] as { type: "f"; value: number }).value;
        const pz = (m.args[3] as { type: "f"; value: number }).value;
        const qx = (m.args[4] as { type: "f"; value: number }).value;
        const qy = (m.args[5] as { type: "f"; value: number }).value;
        const qz = (m.args[6] as { type: "f"; value: number }).value;
        const qw = (m.args[7] as { type: "f"; value: number }).value;
        this.rootPos = {
          pos: { x: px, y: py, z: pz },
          rot: normalizeFiniteQuat(qx, qy, qz, qw),
        };
      } else if (m.address === "/VMC/Ext/Blend/Val") {
        const blendName = (m.args[0] as { type: "s"; value: string }).value;
        const weight = clampUnitWeight((m.args[1] as { type: "f"; value: number }).value);
        if (this.pendingBlends.size < 128 || this.pendingBlends.has(blendName)) {
          this.pendingBlends.set(blendName, weight);
        }
      } else if (m.address === "/VMC/Ext/Blend/Apply") {
        for (const [k, v] of this.pendingBlends.entries()) {
          if (this.committedBlends.size < 128 || this.committedBlends.has(k)) {
            this.committedBlends.set(k, v);
          }
        }
        this.pendingBlends.clear();
      } else if (m.address === "/VMC/Ext/T") {
        this.lastTimestampSec = Math.max(0, (m.args[0] as { type: "f"; value: number }).value);
      }
    }

    this.packetsAccepted += 1;
    this.updatedAtMs = nowMs;
    if (this.onPoseUpdate) {
      try {
        this.onPoseUpdate(this.getPoseSnapshot());
      } catch {
        // Isolate consumer errors.
      }
    }
    return { accepted: true };
  }

  /** Instant `< 50 ms` socket close + full pose-state wipe. */
  async stopAndClear(): Promise<number> {
    const startMs = performance.now();
    this.closedOrLocked = true;
    this.clearPoseState();
    const sock = this.socket;
    this.socket = null;
    this.boundPort = null;
    if (sock) {
      sock.removeAllListeners();
      await new Promise<void>((resolveClose) => {
        try {
          sock.close(() => resolveClose());
        } catch {
          resolveClose();
        }
      });
    }
    const elapsed = Number(Math.max(0, performance.now() - startMs).toFixed(3));
    this.lastTeardownMs = elapsed;
    return elapsed;
  }
}

// =========================================================================
// Unified Loopback VMC / VTube Studio Bridge Controller
// =========================================================================

export interface VmcBridgeOptions {
  initialConfig?: VmcBridgeConfigPatch;
  handsOff?: boolean;
  vaultLocked?: boolean;
  vtsConnectTimeoutMs?: number;
  vtsRpcTimeoutMs?: number;
  now?: () => number;
}

export class VmcBridge {
  private config: VmcBridgeConfig;
  private handsOff: boolean;
  private vaultLocked: boolean;
  private readonly vtsConnectTimeoutMs: number;
  private readonly vtsRpcTimeoutMs: number;
  private readonly now: () => number;

  private udpSocket: UdpSocket | null = null;
  private udpFamily: 4 | 6 | null = null;
  private inboundReceiver: VmcInboundOscReceiver | null = null;
  private vtsClient: VtsLoopbackClient | null = null;
  private framesSentVmc = 0;
  private framesSentVts = 0;
  private lastFrameAt: number | null = null;
  private lastError: string | null = null;
  private lastTeardownMs: number | null = null;

  constructor(options: VmcBridgeOptions = {}) {
    const validated = validateVmcBridgeConfig(
      options.initialConfig ?? {},
      createDefaultVmcBridgeConfig(),
    );
    if (!validated.ok) {
      throw new Error(validated.reason);
    }
    this.handsOff = options.handsOff === true;
    this.vaultLocked = options.vaultLocked === true;
    this.config =
      this.handsOff || this.vaultLocked ? { ...validated.value, enabled: false } : validated.value;
    this.vtsConnectTimeoutMs = options.vtsConnectTimeoutMs ?? VTS_DEFAULT_CONNECT_TIMEOUT_MS;
    this.vtsRpcTimeoutMs = options.vtsRpcTimeoutMs ?? VTS_DEFAULT_RPC_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private scrubError(err: unknown): string {
    let clean = err instanceof Error ? err.message : String(err);
    if (this.config.vtsAuthToken) {
      clean = clean.split(this.config.vtsAuthToken).join("[redacted-vts-token]");
    }
    if (this.vtsClient) {
      clean = this.vtsClient.redactError(clean);
    }
    return withoutSecrets(clean);
  }

  /** Returns a safe, secret-free status snapshot. */
  getStatus(): VmcBridgeStatusView {
    const hostCheck = validateLoopbackHost(this.config.vmcHost);
    const vtsCheck = validateLoopbackWsUrl(this.config.vtsUrl);
    return {
      enabled: this.config.enabled && !this.handsOff && !this.vaultLocked,
      handsOff: this.handsOff,
      mode: this.config.mode,
      vmcTarget: {
        host: this.config.vmcHost,
        resolvedAddress: hostCheck.ok ? hostCheck.resolvedAddress : "127.0.0.1",
        port: this.config.vmcPort,
        active: this.udpSocket !== null || (this.inboundReceiver?.isListening ?? false),
      },
      vtsTarget: {
        url: this.config.vtsUrl,
        resolvedAddress: vtsCheck.ok ? vtsCheck.resolvedAddress : "127.0.0.1",
        port: vtsCheck.ok ? vtsCheck.port : 8001,
        connected: this.vtsClient?.isConnected ?? false,
        authenticated: this.vtsClient?.isAuthenticated ?? false,
        hasAuthToken:
          Boolean(this.config.vtsAuthToken) || (this.vtsClient?.hasAuthToken ?? false),
      },
      framesSentVmc: this.framesSentVmc,
      framesSentVts: this.framesSentVts,
      lastFrameAt: this.lastFrameAt,
      lastError: this.lastError,
    };
  }

  /** Starts bi-directional inbound VMC OSC UDP listening strictly on `127.0.0.1` (`EM-8`). */
  async startInboundReceiver(options: VmcInboundReceiverOptions = {}): Promise<number> {
    if (this.handsOff) {
      throw new Error("Refused inbound VMC receiver: handsOff is active.");
    }
    if (this.vaultLocked) {
      throw new Error("Refused inbound VMC receiver: vault is locked.");
    }
    if (!this.config.enabled) {
      throw new Error("Refused inbound VMC receiver: bridge is disabled (opt-in required).");
    }
    await this.stopInboundReceiver();
    const receiver = new VmcInboundOscReceiver({
      ...options,
      bindHost: options.bindHost ?? "127.0.0.1",
      now: options.now ?? this.now,
    });
    const boundPort = await receiver.start();
    this.inboundReceiver = receiver;
    return boundPort;
  }

  /** Stops the inbound VMC OSC UDP receiver and wipes pose state cleanly. */
  async stopInboundReceiver(): Promise<void> {
    const rx = this.inboundReceiver;
    this.inboundReceiver = null;
    if (rx) {
      await rx.stopAndClear();
    }
  }

  getInboundPoseSnapshot(): VmcInboundPoseSnapshot | null {
    return this.inboundReceiver ? this.inboundReceiver.getPoseSnapshot() : null;
  }

  getInboundStats(): VmcInboundStats | null {
    return this.inboundReceiver ? this.inboundReceiver.getStats() : null;
  }

  getLastTeardownMs(): number | null {
    return this.lastTeardownMs;
  }

  get isVaultLocked(): boolean {
    return this.vaultLocked;
  }

  /** Updates bridge configuration fail-closed with strict loopback enforcement. */
  async configure(patch: VmcBridgeConfigPatch): Promise<VmcBridgeStatusView> {
    const validated = validateVmcBridgeConfig(patch, this.config);
    if (!validated.ok) {
      throw new Error(validated.reason);
    }
    const next = validated.value;
    if (this.handsOff && next.enabled) {
      throw new Error(
        "Cannot enable VMC/VTube Studio bridge while handsOff is active. Clear handsOff first.",
      );
    }
    if (this.vaultLocked && next.enabled) {
      throw new Error(
        "Cannot enable VMC/VTube Studio bridge while vault is locked. Unlock vault first.",
      );
    }

    const wasEnabled = this.config.enabled;
    const vmcTargetChanged =
      next.vmcHost !== this.config.vmcHost || next.vmcPort !== this.config.vmcPort;
    const vtsTargetChanged =
      next.vtsUrl !== this.config.vtsUrl ||
      next.vtsPluginName !== this.config.vtsPluginName ||
      next.vtsPluginDeveloper !== this.config.vtsPluginDeveloper ||
      next.vtsAuthToken !== this.config.vtsAuthToken;

    if (wasEnabled && !next.enabled) {
      await this.emitNeutralBestEffort();
      await this.closeSockets();
    } else {
      if (vmcTargetChanged || (next.mode !== "vmc" && next.mode !== "both")) {
        await this.closeUdpSocket();
      }
      if (vtsTargetChanged || (next.mode !== "vts" && next.mode !== "both")) {
        await this.closeVtsClient();
      }
    }

    this.config = next;
    this.lastError = null;
    return this.getStatus();
  }

  /** Explicitly toggles bridge emission; requires `handsOff === false` to enable. */
  async setEnabled(enabled: boolean): Promise<VmcBridgeStatusView> {
    return this.configure({ enabled });
  }

  /**
   * Hard stop / release for `handsOff`.
   * When `active === true`: immediately refuses new frames, best-effort emits a neutral pose
   * on active handles, clears `enabled`, and closes UDP/WS sockets cleanly.
   * When `active === false`: clears `handsOff` while keeping `enabled: false` until explicitly
   * re-enabled.
   */
  async setHandsOff(active: boolean): Promise<VmcBridgeStatusView> {
    if (active) {
      const startMs = performance.now();
      this.handsOff = true;
      await this.emitNeutralBestEffort();
      this.config = { ...this.config, enabled: false };
      await this.closeSockets();
      this.lastTeardownMs = Number(Math.max(0, performance.now() - startMs).toFixed(3));
      return this.getStatus();
    }
    this.handsOff = false;
    return this.getStatus();
  }

  /**
   * Instant `< 50 ms` vault-lock teardown (`EM-8`): immediately blocks sends, closes inbound
   * and outbound UDP sockets + VTS WebSocket, clears inbound pose state, and clears `enabled`.
   */
  async setVaultLocked(locked: boolean): Promise<VmcBridgeStatusView> {
    if (locked) {
      const startMs = performance.now();
      this.vaultLocked = true;
      this.config = { ...this.config, enabled: false };
      await this.closeSockets();
      this.lastTeardownMs = Number(Math.max(0, performance.now() - startMs).toFixed(3));
      return this.getStatus();
    }
    this.vaultLocked = false;
    return this.getStatus();
  }

  /** Connects and authenticates the loopback VTube Studio WebSocket client. */
  async connectVts(): Promise<VmcBridgeStatusView> {
    if (this.handsOff) {
      throw new Error("Refused VTube Studio connection: handsOff is active.");
    }
    if (!this.config.enabled) {
      throw new Error("Refused VTube Studio connection: bridge is disabled (opt-in required).");
    }
    if (this.config.mode !== "vts" && this.config.mode !== "both") {
      throw new Error(
        `Refused VTube Studio connection: current bridge mode is "${this.config.mode}" (expected "vts" or "both").`,
      );
    }

    const client = this.ensureVtsClient();
    let connectFailure: string | null = null;
    try {
      await client.connectAndAuthenticate();
      this.lastError = null;
    } catch (err) {
      connectFailure = this.scrubError(err);
      this.lastError = connectFailure;
      await this.closeVtsClient();
    }
    if (connectFailure !== null) {
      throw new Error(connectFailure);
    }
    return this.getStatus();
  }

  /** Emits one validated avatar frame over VMC UDP and/or VTube Studio WS (strictly loopback). */
  async sendFrame(rawFrame: VmcAvatarFrame): Promise<VmcBridgeSendResult> {
    if (this.handsOff) {
      return {
        ok: false,
        code: "HANDS_OFF",
        error: "VMC/VTube Studio bridge is stopped because handsOff is active.",
      };
    }
    if (this.vaultLocked) {
      return {
        ok: false,
        code: "DISABLED",
        error: "VMC/VTube Studio bridge is stopped because the vault is locked.",
      };
    }
    if (!this.config.enabled) {
      return {
        ok: false,
        code: "DISABLED",
        error: "VMC/VTube Studio bridge is disabled (opt-in required).",
      };
    }

    const validatedFrame = validateVmcAvatarFrame(rawFrame);
    if (!validatedFrame.ok) {
      return {
        ok: false,
        code: "INVALID_FRAME",
        error: validatedFrame.reason,
      };
    }
    const frame = validatedFrame.value;

    let vmcSent = false;
    let vmcBytes = 0;
    let vtsSent = false;
    let vtsParametersInjected = 0;

    if (this.config.mode === "vmc" || this.config.mode === "both") {
      const hostCheck = validateLoopbackHost(this.config.vmcHost);
      const portCheck = validateLoopbackPort(this.config.vmcPort);
      if (!hostCheck.ok || !portCheck.ok) {
        const reason = !hostCheck.ok ? hostCheck.reason : !portCheck.ok ? portCheck.reason : "Invalid target.";
        this.lastError = reason;
        return { ok: false, code: "INVALID_TARGET", error: reason };
      }
      try {
        const packet = buildVmcFrameBundle(frame, this.now() / 1000);
        await this.sendUdpPacket(packet, hostCheck.resolvedAddress, hostCheck.family, portCheck.value);
        vmcSent = true;
        vmcBytes = packet.byteLength;
        this.framesSentVmc += 1;
      } catch (err) {
        const msg = this.scrubError(err);
        this.lastError = msg;
        return { ok: false, code: "SEND_FAILED", error: msg };
      }
    }

    if (this.config.mode === "vts" || this.config.mode === "both") {
      if (!this.vtsClient || !this.vtsClient.isAuthenticated) {
        const msg = "VTube Studio WebSocket client is not connected and authenticated.";
        this.lastError = msg;
        return { ok: false, code: "VTS_NOT_CONNECTED", error: msg };
      }
      const params = buildVtsParameterValues(frame);
      if (params.length > 0) {
        try {
          await this.vtsClient.injectParameters(params, { faceFound: true });
          vtsSent = true;
          vtsParametersInjected = params.length;
          this.framesSentVts += 1;
        } catch (err) {
          const msg = this.scrubError(err);
          this.lastError = msg;
          return { ok: false, code: "SEND_FAILED", error: msg };
        }
      }
    }

    this.lastFrameAt = this.now();
    this.lastError = null;
    return {
      ok: true,
      vmcSent,
      vtsSent,
      vmcBytes,
      vtsParametersInjected,
    };
  }

  /** Cleanly disconnects active UDP and VTS handles and disables emission. */
  async close(): Promise<void> {
    if (this.config.enabled && !this.handsOff) {
      await this.emitNeutralBestEffort();
    }
    this.config = { ...this.config, enabled: false };
    await this.closeSockets();
  }

  private ensureUdpSocket(family: 4 | 6): UdpSocket {
    if (this.udpSocket && this.udpFamily === family) {
      return this.udpSocket;
    }
    if (this.udpSocket) {
      try {
        this.udpSocket.close();
      } catch {
        // Ignore close errors.
      }
      this.udpSocket = null;
      this.udpFamily = null;
    }
    const sock = createSocket(family === 6 ? "udp6" : "udp4");
    sock.on("error", (err) => {
      this.lastError = this.scrubError(err);
    });
    this.udpSocket = sock;
    this.udpFamily = family;
    return sock;
  }

  private sendUdpPacket(
    packet: Buffer,
    resolvedAddress: "127.0.0.1" | "::1",
    family: 4 | 6,
    port: number,
  ): Promise<void> {
    const sock = this.ensureUdpSocket(family);
    return new Promise<void>((resolveSend, rejectSend) => {
      sock.send(packet, port, resolvedAddress, (err) => {
        if (err) rejectSend(err);
        else resolveSend();
      });
    });
  }

  private ensureVtsClient(): VtsLoopbackClient {
    if (this.vtsClient) return this.vtsClient;
    this.vtsClient = new VtsLoopbackClient({
      url: this.config.vtsUrl,
      pluginName: this.config.vtsPluginName,
      pluginDeveloper: this.config.vtsPluginDeveloper,
      ...(this.config.vtsAuthToken ? { authToken: this.config.vtsAuthToken } : {}),
      connectTimeoutMs: this.vtsConnectTimeoutMs,
      rpcTimeoutMs: this.vtsRpcTimeoutMs,
    });
    return this.vtsClient;
  }

  private async emitNeutralBestEffort(): Promise<void> {
    if (!this.config.sendNeutralOnStop) return;
    const neutral = createNeutralVmcFrame(this.now() / 1000);

    if (this.udpSocket && (this.config.mode === "vmc" || this.config.mode === "both")) {
      const hostCheck = validateLoopbackHost(this.config.vmcHost);
      const portCheck = validateLoopbackPort(this.config.vmcPort);
      if (hostCheck.ok && portCheck.ok) {
        try {
          const packet = buildVmcFrameBundle(neutral, this.now() / 1000);
          await this.sendUdpPacket(
            packet,
            hostCheck.resolvedAddress,
            hostCheck.family,
            portCheck.value,
          );
          this.framesSentVmc += 1;
        } catch {
          // Best-effort neutralization during stop/handsOff.
        }
      }
    }

    if (
      this.vtsClient &&
      this.vtsClient.isAuthenticated &&
      (this.config.mode === "vts" || this.config.mode === "both")
    ) {
      try {
        const params = buildVtsParameterValues(neutral);
        await this.vtsClient.injectParameters(params, {
          faceFound: false,
          timeoutMs: NEUTRAL_STOP_TIMEOUT_MS,
        });
        this.framesSentVts += 1;
      } catch {
        // Best-effort neutralization during stop/handsOff.
      }
    }
  }

  private async closeUdpSocket(): Promise<void> {
    const sock = this.udpSocket;
    this.udpSocket = null;
    this.udpFamily = null;
    if (!sock) return;
    await new Promise<void>((resolveClose) => {
      try {
        sock.close(() => resolveClose());
      } catch {
        resolveClose();
      }
    });
  }

  private async closeVtsClient(): Promise<void> {
    const client = this.vtsClient;
    this.vtsClient = null;
    if (!client) return;
    await client.close();
  }

  private async closeSockets(): Promise<void> {
    await Promise.all([
      this.closeUdpSocket(),
      this.stopInboundReceiver(),
      this.closeVtsClient(),
    ]);
  }
}

// =========================================================================
// Zero-Collision Electron IPC Registration Helper (No Runtime Electron Import)
// =========================================================================

/** Minimal structural `ipcMain` contract compatible with `Electron.IpcMain` and test fakes. */
export interface VmcBridgeIpcMainLike<TEvent = unknown> {
  handle(channel: string, listener: (event: TEvent, ...args: unknown[]) => unknown): void;
  removeHandler?(channel: string): void;
}

export interface RegisterVmcBridgeIpcDeps<TEvent = unknown> {
  bridge: VmcBridge;
  /** Fail-closed encrypted-data lock guard invoked on mutating IPC calls. */
  assertDataUnlocked: (actionLabel: string) => void;
  /** Live `handsOff` state provider; when true, mutating/emission calls fail closed. */
  isHandsOff: () => boolean;
  /** Optional trusted-window origin guard. */
  fromTrustedWindow?: (event: TEvent) => boolean;
  /** Optional callback invoked after state-mutating IPC calls succeed. */
  onChanged?: (status: VmcBridgeStatusView) => void;
}

export interface VmcBridgeIpcRegistration {
  dispose(): void;
}

/**
 * Registers all `VMC_BRIDGE_CHANNELS` handlers cleanly so `p3-integrator` can wire the
 * loopback VMC/VTube Studio bridge in main-process bootstrap in ~3 lines with zero conflicts.
 *
 * Security guarantees:
 * - Enforces `fromTrustedWindow` (when provided) on every channel.
 * - Enforces `assertDataUnlocked()` on every mutating IPC call.
 * - Enforces `isHandsOff()` fail-closed on mutating/emission calls (and hard-stops the bridge).
 */
export function registerVmcBridgeIpc<TEvent = unknown>(
  ipcMain: VmcBridgeIpcMainLike<TEvent>,
  deps: RegisterVmcBridgeIpcDeps<TEvent>,
): VmcBridgeIpcRegistration {
  const assertTrusted = (event: TEvent): void => {
    if (deps.fromTrustedWindow && !deps.fromTrustedWindow(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  const enforceNotHandsOff = async (actionLabel: string): Promise<void> => {
    if (deps.isHandsOff()) {
      await deps.bridge.setHandsOff(true);
      throw new Error(`Refused ${actionLabel}: handsOff is active.`);
    }
  };

  ipcMain.handle(VMC_BRIDGE_CHANNELS.status, async (event): Promise<VmcBridgeStatusView> => {
    assertTrusted(event);
    if (deps.isHandsOff() && !deps.bridge.getStatus().handsOff) {
      await deps.bridge.setHandsOff(true);
    }
    return deps.bridge.getStatus();
  });

  ipcMain.handle(
    VMC_BRIDGE_CHANNELS.configure,
    async (event, rawPatch: unknown = {}): Promise<VmcBridgeStatusView> => {
      assertTrusted(event);
      deps.assertDataUnlocked("configuring the VMC/VTube Studio bridge");
      await enforceNotHandsOff("configuring the VMC/VTube Studio bridge");
      const status = await deps.bridge.configure(rawPatch as VmcBridgeConfigPatch);
      deps.onChanged?.(status);
      return status;
    },
  );

  ipcMain.handle(
    VMC_BRIDGE_CHANNELS.setEnabled,
    async (event, rawArg: unknown): Promise<VmcBridgeStatusView> => {
      assertTrusted(event);
      deps.assertDataUnlocked("toggling the VMC/VTube Studio bridge");
      const enabled =
        typeof rawArg === "boolean"
          ? rawArg
          : typeof rawArg === "object" &&
              rawArg !== null &&
              !Array.isArray(rawArg) &&
              (rawArg as Record<string, unknown>)["enabled"] === true;
      if (enabled) {
        await enforceNotHandsOff("enabling the VMC/VTube Studio bridge");
      }
      const status = await deps.bridge.setEnabled(enabled);
      deps.onChanged?.(status);
      return status;
    },
  );

  ipcMain.handle(
    VMC_BRIDGE_CHANNELS.sendFrame,
    async (event, rawFrame: unknown): Promise<VmcBridgeSendResult> => {
      assertTrusted(event);
      deps.assertDataUnlocked("sending a VMC/VTube Studio avatar frame");
      await enforceNotHandsOff("sending a VMC/VTube Studio avatar frame");
      return deps.bridge.sendFrame(rawFrame as VmcAvatarFrame);
    },
  );

  ipcMain.handle(
    VMC_BRIDGE_CHANNELS.connectVts,
    async (event): Promise<VmcBridgeStatusView> => {
      assertTrusted(event);
      deps.assertDataUnlocked("connecting the VTube Studio loopback bridge");
      await enforceNotHandsOff("connecting the VTube Studio loopback bridge");
      const status = await deps.bridge.connectVts();
      deps.onChanged?.(status);
      return status;
    },
  );

  ipcMain.handle(
    VMC_BRIDGE_CHANNELS.disconnect,
    async (event): Promise<VmcBridgeStatusView> => {
      assertTrusted(event);
      deps.assertDataUnlocked("disconnecting the VMC/VTube Studio bridge");
      await deps.bridge.close();
      const status = deps.bridge.getStatus();
      deps.onChanged?.(status);
      return status;
    },
  );

  ipcMain.handle(
    VMC_BRIDGE_CHANNELS.setHandsOff,
    async (event, rawArg: unknown): Promise<VmcBridgeStatusView> => {
      assertTrusted(event);
      const active =
        typeof rawArg === "boolean"
          ? rawArg
          : typeof rawArg === "object" &&
              rawArg !== null &&
              !Array.isArray(rawArg) &&
              (rawArg as Record<string, unknown>)["active"] === true;
      if (!active) {
        deps.assertDataUnlocked("clearing VMC/VTube Studio bridge handsOff");
        await enforceNotHandsOff("clearing VMC/VTube Studio bridge handsOff");
      }
      const status = await deps.bridge.setHandsOff(active);
      deps.onChanged?.(status);
      return status;
    },
  );

  const channels = Object.values(VMC_BRIDGE_CHANNELS);
  return {
    dispose(): void {
      for (const ch of channels) {
        ipcMain.removeHandler?.(ch);
      }
    },
  };
}
