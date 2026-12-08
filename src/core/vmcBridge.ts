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
const NEUTRAL_STOP_TIMEOUT_MS = 250;
const RAD_TO_DEG = 180 / Math.PI;
const VTS_MAX_FACE_ANGLE_DEG = 30;
const OSC_IMMEDIATE_TIMETAG = 1n;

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

function readOscString(buf: Buffer, offset: number): { value: string; nextOffset: number } {
  let nulIdx = -1;
  for (let i = offset; i < buf.byteLength; i += 1) {
    if (buf[i] === 0) {
      nulIdx = i;
      break;
    }
  }
  if (nulIdx < 0) {
    throw new Error("Unterminated OSC string (missing NUL terminator).");
  }
  const value = buf.subarray(offset, nulIdx).toString("utf8");
  const lenWithNul = nulIdx - offset + 1;
  const paddedLen = (lenWithNul + 3) & ~3;
  const nextOffset = offset + paddedLen;
  if (nextOffset > buf.byteLength) {
    throw new Error("Truncated OSC string padding.");
  }
  return { value, nextOffset };
}

/** Decodes an OSC 1.0 message or `#bundle` packet from wire bytes. */
export function decodeOscPacket(buf: Buffer, depth = 0): OscPacket {
  if (depth > 8) {
    throw new Error("OSC bundle nesting depth exceeded.");
  }
  if (buf.byteLength < 4 || buf.byteLength % 4 !== 0) {
    throw new Error(`Invalid OSC packet length (${buf.byteLength}).`);
  }
  const first = readOscString(buf, 0);
  if (first.value === "#bundle") {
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
      elements.push(decodeOscPacket(buf.subarray(offset, offset + size), depth + 1));
      offset += size;
    }
    return { kind: "bundle", timetag, elements };
  }

  if (!first.value.startsWith("/")) {
    throw new Error(`Invalid OSC message address "${first.value}".`);
  }
  const typeTagRes = readOscString(buf, first.nextOffset);
  if (!typeTagRes.value.startsWith(",")) {
    throw new Error(`Invalid OSC type tag string "${typeTagRes.value}".`);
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
        args.push({ type: "f", value: buf.readFloatBE(offset) });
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
        const padded = (size + 3) & ~3;
        if (size < 0 || offset + padded > buf.byteLength) {
          throw new Error("Truncated OSC blob payload.");
        }
        args.push({ type: "b", value: new Uint8Array(buf.subarray(offset, offset + size)) });
        offset += padded;
        break;
      }
      default:
        throw new Error(`Unsupported OSC type tag "${String(tag)}".`);
    }
  }

  return { kind: "message", address: first.value, args };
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
// Unified Loopback VMC / VTube Studio Bridge Controller
// =========================================================================

export interface VmcBridgeOptions {
  initialConfig?: VmcBridgeConfigPatch;
  handsOff?: boolean;
  vtsConnectTimeoutMs?: number;
  vtsRpcTimeoutMs?: number;
  now?: () => number;
}

export class VmcBridge {
  private config: VmcBridgeConfig;
  private handsOff: boolean;
  private readonly vtsConnectTimeoutMs: number;
  private readonly vtsRpcTimeoutMs: number;
  private readonly now: () => number;

  private udpSocket: UdpSocket | null = null;
  private udpFamily: 4 | 6 | null = null;
  private vtsClient: VtsLoopbackClient | null = null;
  private framesSentVmc = 0;
  private framesSentVts = 0;
  private lastFrameAt: number | null = null;
  private lastError: string | null = null;

  constructor(options: VmcBridgeOptions = {}) {
    const validated = validateVmcBridgeConfig(
      options.initialConfig ?? {},
      createDefaultVmcBridgeConfig(),
    );
    if (!validated.ok) {
      throw new Error(validated.reason);
    }
    this.handsOff = options.handsOff === true;
    this.config = this.handsOff ? { ...validated.value, enabled: false } : validated.value;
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
      enabled: this.config.enabled && !this.handsOff,
      handsOff: this.handsOff,
      mode: this.config.mode,
      vmcTarget: {
        host: this.config.vmcHost,
        resolvedAddress: hostCheck.ok ? hostCheck.resolvedAddress : "127.0.0.1",
        port: this.config.vmcPort,
        active: this.udpSocket !== null,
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
      this.handsOff = true;
      await this.emitNeutralBestEffort();
      this.config = { ...this.config, enabled: false };
      await this.closeSockets();
      return this.getStatus();
    }
    this.handsOff = false;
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
    await Promise.all([this.closeUdpSocket(), this.closeVtsClient()]);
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
