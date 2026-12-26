import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { OWNER_ONLY_TOOLS } from "./household.ts";
import type { PairedDevice } from "./station.ts";

/**
 * Zero-dependency RFC 6455 WebSocket 20 ms Opus/PCM16 Voice Stream server for Astra Station.
 *
 * Security & runtime contracts:
 * - Reuses Station's single-port TLS/mTLS `https.Server` (`server.on("upgrade", ...)` on
 *   `/api/voice/stream`). Authentication, real mTLS cert pin check, owner-only enforcement,
 *   and `handsOff` checks all execute BEFORE sending `101 Switching Protocols`.
 * - Decouples upgraded authenticated voice sockets from HTTP timeouts (`setTimeout(0)`)
 *   and unauthenticated `DOOR_PLACES_PER_ADDRESS` flood slots, using a 20 s ping/pong heartbeat.
 * - Strict `1` active voice stream per owner (new stream cleanly replaces previous with
 *   RFC 6455 close code `4009` `"replaced"` — zero zombie sockets).
 * - Strict `<= 64 KiB` max frame payload (`1009` on oversize) and bounded outbound backpressure.
 * - `< 50 ms` `handsOff` / revocation drop with immediate `AbortController.abort()` + socket close/destroy.
 * - Tags every turn with `{ authSource: "remote_voice", voiceDerivedProfile: true, audioTaint: true }`
 *   (inheriting `VOICE_DERIVED_PROFILES` — never `OWNER_ONLY_TOOLS`, destructive, or `pcOnly`).
 * - GameWatch 0-VRAM CPU lane guard (`{ type: "lane", lane: "cpu_fast", reason: "game_mode" }`
 *   + `preferZeroVramTts: true`).
 */

export const VOICE_STREAM_PATH = "/api/voice/stream";
export const VOICE_WS_PROTOCOL = "astra-voice-v1";
export const VOICE_WS_TICKET_PREFIX = "astra-ticket.";
const VOICE_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export const MAX_VOICE_WS_FRAME_BYTES = 65_536;
export const MAX_VOICE_WS_OUTBOUND_BYTES = 256 * 1024;
export const MAX_VOICE_TURN_AUDIO_BYTES = 4 * 1024 * 1024;
export const MAX_VOICE_TURN_FRAMES = 3_000;
export const VOICE_WS_HEARTBEAT_MS = 20_000;

export const VOICE_FRAME_CODEC_OPUS = 0x01;
export const VOICE_FRAME_CODEC_PCM16 = 0x02;

export const VOICE_WS_CLOSE_NORMAL = 1000;
export const VOICE_WS_CLOSE_GOING_AWAY = 1001;
export const VOICE_WS_CLOSE_PROTOCOL_ERROR = 1002;
export const VOICE_WS_CLOSE_TOO_BIG = 1009;
export const VOICE_WS_CLOSE_UNAUTHORIZED = 4001;
export const VOICE_WS_CLOSE_HANDS_OFF = 4003;
export const VOICE_WS_CLOSE_BACKPRESSURE = 4008;
export const VOICE_WS_CLOSE_REPLACED = 4009;

export const COMPANION_PROTOCOL_VERSION = 4;
export const MIN_COMPANION_PROTOCOL_VERSION = 1;
export const COMPANION_CAPABILITIES = [
  "opus-wss-v1",
  "mtls-pinned",
  "qr-pair-mesh",
  "revoke-everywhere-v1",
] as const;

export type CompanionCapability = (typeof COMPANION_CAPABILITIES)[number];
export type VoiceStreamCodec = "opus" | "pcm16";
export type VoiceStreamSampleRate = 48_000 | 16_000;
export type VoiceStreamLane = "default" | "cpu_fast";

/** What her spoken reply is sent as. The PC has no Opus encoder, so it is always PCM16, mono. */
export interface VoiceReplyFormat {
  readonly codec: "pcm16";
  readonly sampleRate: 48_000 | 24_000 | 16_000;
}

/** Her voice is made at this rate, so nothing is lost or invented on the way. */
const DEFAULT_REPLY_SAMPLE_RATE = 24_000;
/**
 * How much of a reply is sent before its time to be heard. Enough for a stumble of the network;
 * a phone that is told to be quiet has no more than this on its way.
 */
export const VOICE_REPLY_AHEAD_MS = 2_000;
/** A reply waits while this much is still to leave for the phone, well under the hard limit. */
const REPLY_OUTBOUND_BYTES = 64 * 1024;
/** A phone that takes nothing for this long is not coming back for the rest. */
const REPLY_STALLED_MS = 10_000;

/**
 * The format of a reply to the turn a `start` message opens, or null when no sound may be sent.
 * A client that names `replyCodec` is told the format in `started`. An app from before that field
 * decodes sound as what it sends itself: PCM16 at its own rate is right for one that sends PCM16,
 * and a framed client reads the codec on each frame. Raw Opus clients would put PCM16 through
 * their Opus decoder, which is noise at best, so they are sent no sound. The words are in
 * `reply-end` all the same, but the apps that lack the field do not show them there: their user
 * reads the answer in the conversation.
 */
function replyFormatFor(
  start: Record<string, unknown>,
  turn: { codec: VoiceStreamCodec; sampleRate: VoiceStreamSampleRate; rawMode: boolean },
): VoiceReplyFormat | null {
  if (start["replyCodec"] === "pcm16") {
    const asked = start["replySampleRate"];
    const sampleRate =
      asked === 16_000 || asked === 24_000 || asked === 48_000 ? asked : DEFAULT_REPLY_SAMPLE_RATE;
    return { codec: "pcm16", sampleRate };
  }
  if (turn.codec === "pcm16" || !turn.rawMode) {
    return { codec: "pcm16", sampleRate: turn.sampleRate };
  }
  return null;
}

export interface RemoteVoiceTurnAuthContext {
  readonly authSource: "remote_voice";
  readonly voiceDerivedProfile: true;
  readonly audioTaint: true;
  readonly blockedTools: ReadonlySet<string>;
  readonly allowDestructive: false;
  readonly allowPcOnly: false;
}

/**
 * Builds the immutable remote-voice security context attached to every `/api/voice/stream` turn.
 * Inherits the `VOICE_DERIVED_PROFILES` boundary: read-only/chat/fast-safe only, NEVER
 * `OWNER_ONLY_TOOLS`, destructive operations, or `pcOnly` approvals.
 */
export function createRemoteVoiceAuthContext(): RemoteVoiceTurnAuthContext {
  return {
    authSource: "remote_voice",
    voiceDerivedProfile: true,
    audioTaint: true,
    blockedTools: OWNER_ONLY_TOOLS,
    allowDestructive: false,
    allowPcOnly: false,
  };
}

/**
 * Authoritative guard checking whether a tool invocation is permissible from a remote voice turn.
 */
export function isRemoteVoiceToolAllowed(
  tool: string,
  opts?: { isDestructive?: boolean; pcOnly?: boolean },
): boolean {
  if (opts?.isDestructive === true || opts?.pcOnly === true) return false;
  return !OWNER_ONLY_TOOLS.has(tool.trim());
}

export interface VoiceStreamAudioFrame {
  readonly codec: VoiceStreamCodec;
  readonly seq: number;
  readonly payload: Buffer;
  readonly rawFrame: Buffer;
  readonly receivedAtMs: number;
}

export interface VoiceStreamTurnContext {
  readonly turnId: string;
  readonly device: PairedDevice;
  readonly codec: VoiceStreamCodec;
  readonly sampleRate: VoiceStreamSampleRate;
  readonly frameMs: number;
  readonly rawMode: boolean;
  readonly frames: readonly VoiceStreamAudioFrame[];
  readonly transcript?: string;
  readonly signal: AbortSignal;
  readonly lane: VoiceStreamLane;
  readonly preferZeroVramTts: boolean;
  /** What a spoken reply must be made as; null when this client could only play it wrong. */
  readonly replyFormat: VoiceReplyFormat | null;
  readonly auth: RemoteVoiceTurnAuthContext;
  /** Sends a binary audio chunk back over the stream. Returns false if aborted or closed. */
  sendAudioChunk(
    chunk: Buffer | Uint8Array,
    opts?: { codec?: VoiceStreamCodec; seq?: number; raw?: boolean },
  ): boolean;
  /** Sends a JSON control/event message back over the stream. */
  sendEvent(event: Record<string, unknown>): boolean;
}

export interface VoiceStreamTurnResult {
  readonly transcript?: string;
  readonly reply?: string;
  /** What `audioChunks` hold; with PCM16 they are at the turn's `replyFormat` rate. */
  readonly codec?: VoiceStreamCodec;
  readonly audioChunks?:
    | AsyncIterable<Buffer | Uint8Array>
    | Iterable<Buffer | Uint8Array>
    | readonly (Buffer | Uint8Array)[];
}

export type VoiceUpgradeAuthResult =
  | {
      readonly ok: true;
      readonly device: PairedDevice;
      readonly ownerKey: string;
      readonly session: string;
      readonly negotiatedProtocol?: string;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly body: Record<string, unknown>;
    };

export type VoiceStreamTurnHandler =
  | ((turn: VoiceStreamTurnContext) => Promise<VoiceStreamTurnResult | undefined> | VoiceStreamTurnResult | undefined)
  | ((turn: VoiceStreamTurnContext) => Promise<void> | void);

export interface StationVoiceStreamServerOptions {
  authenticateUpgrade(request: IncomingMessage, socket: Duplex): VoiceUpgradeAuthResult;
  onUpgraded?(socket: Duplex): void;
  isSessionAlive(deviceId: string, session: string): boolean;
  isHandsOff(): boolean;
  isGameActive(): boolean;
  onTurn: VoiceStreamTurnHandler;
  onFrame?(
    frame: VoiceStreamAudioFrame,
    meta: {
      device: PairedDevice;
      turnId: string;
      codec: VoiceStreamCodec;
      sampleRate: VoiceStreamSampleRate;
      frameMs: number;
    },
  ): void;
  heartbeatMs?: number;
  maxFrameBytes?: number;
  maxOutboundBytes?: number;
  now?: () => number;
}

/** Encodes a 2-byte `[codecId, seq]` header + audio payload for `/api/voice/stream`. */
export function encodeVoiceAudioFrame(
  codec: VoiceStreamCodec,
  seq: number,
  payload: Buffer | Uint8Array,
): Buffer {
  const body = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  const out = Buffer.allocUnsafe(2 + body.length);
  out[0] = codec === "pcm16" ? VOICE_FRAME_CODEC_PCM16 : VOICE_FRAME_CODEC_OPUS;
  out[1] = seq & 0xff;
  body.copy(out, 2);
  return out;
}

/** Decodes either a 2-byte-header audio frame (`[codecId, seq, ...payload]`) or a raw packet. */
export function decodeVoiceAudioFrame(
  frame: Buffer,
  fallbackCodec: VoiceStreamCodec,
  fallbackSeq: number,
  forceRaw = false,
  receivedAtMs = Date.now(),
): VoiceStreamAudioFrame {
  if (
    !forceRaw &&
    frame.length >= 2 &&
    (frame[0] === VOICE_FRAME_CODEC_OPUS || frame[0] === VOICE_FRAME_CODEC_PCM16)
  ) {
    const codec: VoiceStreamCodec =
      frame[0] === VOICE_FRAME_CODEC_PCM16 ? "pcm16" : "opus";
    const seq = frame[1] ?? fallbackSeq & 0xff;
    return {
      codec,
      seq,
      payload: Buffer.from(frame.subarray(2)),
      rawFrame: frame,
      receivedAtMs,
    };
  }
  return {
    codec: fallbackCodec,
    seq: fallbackSeq & 0xff,
    payload: frame,
    rawFrame: frame,
    receivedAtMs,
  };
}

/** Computes the RFC 6455 `Sec-WebSocket-Accept` digest for a client's `Sec-WebSocket-Key`. */
export function computeWebSocketAccept(key: string): string {
  return createHash("sha1").update(`${key}${VOICE_WS_GUID}`).digest("base64");
}

function isValidWebSocketKey(key: string): boolean {
  if (!key || key.length > 64 || !/^[A-Za-z0-9+/]+=*$/.test(key)) return false;
  try {
    return Buffer.from(key, "base64").byteLength === 16;
  } catch {
    return false;
  }
}

/** Encodes a single RFC 6455 frame. Server-to-client frames are unmasked; client frames may mask. */
export function encodeWsFrame(
  opcode: number,
  payload: Buffer = Buffer.alloc(0),
  options?: { fin?: boolean; mask?: boolean },
): Buffer {
  const fin = options?.fin !== false ? 0x80 : 0x00;
  const masked = options?.mask === true;
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 65_535) headerLen = 4;
  else if (len > 65_535) headerLen = 10;

  const maskLen = masked ? 4 : 0;
  const frame = Buffer.allocUnsafe(headerLen + maskLen + len);
  frame[0] = fin | (opcode & 0x0f);

  let offset = 2;
  const maskBit = masked ? 0x80 : 0x00;
  if (len < 126) {
    frame[1] = maskBit | len;
  } else if (len <= 65_535) {
    frame[1] = maskBit | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = maskBit | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (masked) {
    const maskKey = randomBytes(4);
    maskKey.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i += 1) {
      frame[offset + i] = (payload[i] ?? 0) ^ (maskKey[i & 3] ?? 0);
    }
  } else if (len > 0) {
    payload.copy(frame, offset);
  }
  return frame;
}

/** Encodes an RFC 6455 Close (`0x8`) frame with status code and optional UTF-8 reason (<= 123 bytes). */
export function encodeWsCloseFrame(code: number, reason = "", mask = false): Buffer {
  const reasonBuf = Buffer.from(reason, "utf8").subarray(0, 123);
  const body = Buffer.allocUnsafe(2 + reasonBuf.length);
  body.writeUInt16BE(code & 0xffff, 0);
  reasonBuf.copy(body, 2);
  return encodeWsFrame(0x8, body, { mask });
}

export interface DecodedWsMessage {
  readonly opcode: number;
  readonly payload: Buffer;
}

export interface WsDecodeError {
  readonly code: number;
  readonly reason: string;
}

/**
 * Incremental RFC 6455 frame parser supporting arbitrary TCP segmentation, fragmentation,
 * mandatory masking validation, and immediate header-level oversize frame rejection (`1009`).
 */
export class WsFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private fragOpcode: number | null = null;
  private fragChunks: Buffer[] = [];
  private fragBytes = 0;
  private readonly maxFrameBytes: number;
  private readonly requireMasked: boolean;

  constructor(options?: { maxFrameBytes?: number; requireMasked?: boolean }) {
    this.maxFrameBytes = options?.maxFrameBytes ?? MAX_VOICE_WS_FRAME_BYTES;
    this.requireMasked = options?.requireMasked ?? true;
  }

  push(chunk: Buffer): { messages: DecodedWsMessage[]; error: WsDecodeError | null } {
    if (chunk.length > 0) {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    }
    const messages: DecodedWsMessage[] = [];

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0] ?? 0;
      const b1 = this.buffer[1] ?? 0;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;

      if (rsv !== 0) {
        return {
          messages,
          error: { code: VOICE_WS_CLOSE_PROTOCOL_ERROR, reason: "Reserved WebSocket bits set." },
        };
      }
      if (this.requireMasked && !masked) {
        return {
          messages,
          error: { code: VOICE_WS_CLOSE_PROTOCOL_ERROR, reason: "Client frames must be masked." },
        };
      }
      const isControl = (opcode & 0x08) !== 0;
      const validOpcode =
        opcode === 0x0 ||
        opcode === 0x1 ||
        opcode === 0x2 ||
        opcode === 0x8 ||
        opcode === 0x9 ||
        opcode === 0xa;
      if (!validOpcode) {
        return {
          messages,
          error: { code: VOICE_WS_CLOSE_PROTOCOL_ERROR, reason: "Unsupported WebSocket opcode." },
        };
      }
      if (isControl && (!fin || payloadLen > 125)) {
        return {
          messages,
          error: { code: VOICE_WS_CLOSE_PROTOCOL_ERROR, reason: "Invalid WebSocket control frame." },
        };
      }

      let offset = 2;
      if (payloadLen === 126) {
        if (this.buffer.length < 4) break;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) break;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxFrameBytes)) {
          return {
            messages,
            error: {
              code: VOICE_WS_CLOSE_TOO_BIG,
              reason: `Frame exceeds ${this.maxFrameBytes} byte limit.`,
            },
          };
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxFrameBytes) {
        return {
          messages,
          error: {
            code: VOICE_WS_CLOSE_TOO_BIG,
            reason: `Frame exceeds ${this.maxFrameBytes} byte limit.`,
          },
        };
      }

      const maskLen = masked ? 4 : 0;
      const totalFrameLen = offset + maskLen + payloadLen;
      if (this.buffer.length < totalFrameLen) break;

      let payload: Buffer;
      if (masked) {
        const maskKey = this.buffer.subarray(offset, offset + 4);
        const raw = this.buffer.subarray(offset + 4, totalFrameLen);
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = (raw[i] ?? 0) ^ (maskKey[i & 3] ?? 0);
        }
      } else {
        payload = Buffer.from(this.buffer.subarray(offset, totalFrameLen));
      }

      this.buffer =
        totalFrameLen === this.buffer.length
          ? Buffer.alloc(0)
          : this.buffer.subarray(totalFrameLen);

      if (isControl) {
        messages.push({ opcode, payload });
        continue;
      }

      if (opcode === 0x0) {
        if (this.fragOpcode === null) {
          return {
            messages,
            error: {
              code: VOICE_WS_CLOSE_PROTOCOL_ERROR,
              reason: "Unexpected continuation frame.",
            },
          };
        }
        this.fragBytes += payload.length;
        if (this.fragBytes > this.maxFrameBytes) {
          return {
            messages,
            error: {
              code: VOICE_WS_CLOSE_TOO_BIG,
              reason: `Fragmented message exceeds ${this.maxFrameBytes} byte limit.`,
            },
          };
        }
        this.fragChunks.push(payload);
        if (fin) {
          const combined = Buffer.concat(this.fragChunks);
          const doneOpcode = this.fragOpcode;
          this.fragOpcode = null;
          this.fragChunks = [];
          this.fragBytes = 0;
          messages.push({ opcode: doneOpcode, payload: combined });
        }
        continue;
      }

      if (this.fragOpcode !== null) {
        return {
          messages,
          error: {
            code: VOICE_WS_CLOSE_PROTOCOL_ERROR,
            reason: "Interleaved data frame during fragmented message.",
          },
        };
      }
      if (!fin) {
        this.fragOpcode = opcode;
        this.fragChunks = [payload];
        this.fragBytes = payload.length;
        continue;
      }
      messages.push({ opcode, payload });
    }

    return { messages, error: null };
  }
}

const HTTP_REASONS: Readonly<Record<number, string>> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  421: "Misdirected Request",
  426: "Upgrade Required",
  429: "Too Many Requests",
};

function writeHttpRejection(
  socket: Duplex,
  status: number,
  body: Record<string, unknown>,
): void {
  if (socket.destroyed) return;
  const payload = JSON.stringify(body);
  const reason = HTTP_REASONS[status] ?? "Error";
  const head = [
    `HTTP/1.1 ${status} ${reason}`,
    "Content-Type: application/json; charset=utf-8",
    "Cache-Control: no-store",
    "X-Content-Type-Options: nosniff",
    "Referrer-Policy: no-referrer",
    "Connection: close",
    `Content-Length: ${Buffer.byteLength(payload)}`,
    "",
    payload,
  ].join("\r\n");
  try {
    socket.end(head);
  } catch {
    socket.destroy();
    return;
  }
  const killTimer = setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, 1_000);
  killTimer.unref();
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function waitOrAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

interface ActiveVoiceConnection {
  readonly id: string;
  readonly device: PairedDevice;
  readonly ownerKey: string;
  readonly session: string;
  readonly socket: Duplex;
  readonly decoder: WsFrameDecoder;
  heartbeat: NodeJS.Timeout | null;
  awaitingPong: boolean;
  closed: boolean;
  // Utterance capture state
  turnId: string;
  codec: VoiceStreamCodec;
  sampleRate: VoiceStreamSampleRate;
  frameMs: number;
  readonly defaultRawMode: boolean;
  rawMode: boolean;
  replyFormat: VoiceReplyFormat | null;
  frames: VoiceStreamAudioFrame[];
  turnBytes: number;
  /** The client was told that this utterance is full. It is told once, not once per frame. */
  toldFull: boolean;
  nextSeq: number;
  outSeq: number;
  activeTurnAbort: AbortController | null;
  activeTurnId: string | null;
}

export class StationVoiceStreamServer {
  private readonly opts: StationVoiceStreamServerOptions;
  private readonly byOwner = new Map<string, ActiveVoiceConnection>();
  private readonly connections = new Set<ActiveVoiceConnection>();

  constructor(opts: StationVoiceStreamServerOptions) {
    this.opts = opts;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private heartbeatMs(): number {
    return Math.max(50, this.opts.heartbeatMs ?? VOICE_WS_HEARTBEAT_MS);
  }

  private maxFrameBytes(): number {
    return this.opts.maxFrameBytes ?? MAX_VOICE_WS_FRAME_BYTES;
  }

  private maxOutboundBytes(): number {
    return this.opts.maxOutboundBytes ?? MAX_VOICE_WS_OUTBOUND_BYTES;
  }

  activeCount(): number {
    return this.connections.size;
  }

  activeCountForDevice(deviceId: string): number {
    let count = 0;
    for (const conn of this.connections) {
      if (!conn.closed && conn.device.id === deviceId) count += 1;
    }
    return count;
  }

  hasActiveStreamForDevice(deviceId: string): boolean {
    return this.activeCountForDevice(deviceId) > 0;
  }

  /**
   * Handles HTTP `Upgrade` on Station's `https.Server`.
   * Executes path/header validation, auth, mTLS, owner-only, and `handsOff` BEFORE `101`.
   */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => {
      if (!socket.destroyed) socket.destroy();
    });

    const path = (request.url ?? "/").split("?")[0] ?? "/";
    if (path !== VOICE_STREAM_PATH) {
      writeHttpRejection(socket, 404, { error: "There is nothing here." });
      return;
    }

    if (request.method !== "GET") {
      writeHttpRejection(socket, 405, { error: "WebSocket upgrade requires GET." });
      return;
    }

    const upgradeHeader = String(request.headers.upgrade ?? "").trim().toLowerCase();
    const connectionTokens = String(request.headers.connection ?? "")
      .toLowerCase()
      .split(",")
      .map((part) => part.trim());
    const version = String(request.headers["sec-websocket-version"] ?? "").trim();
    const wsKey = String(request.headers["sec-websocket-key"] ?? "").trim();

    if (
      upgradeHeader !== "websocket" ||
      !connectionTokens.includes("upgrade") ||
      version !== "13" ||
      !isValidWebSocketKey(wsKey)
    ) {
      writeHttpRejection(socket, 400, { error: "Invalid RFC 6455 WebSocket upgrade request." });
      return;
    }

    const authResult = this.opts.authenticateUpgrade(request, socket);
    if (!authResult.ok) {
      writeHttpRejection(socket, authResult.status, authResult.body);
      return;
    }

    if (this.opts.isHandsOff()) {
      writeHttpRejection(socket, 403, { error: "hands-off" });
      return;
    }

    const { device, ownerKey, session, negotiatedProtocol } = authResult;

    // Enforce strict 1 active voice stream per owner: close previous with 4009 "replaced".
    const prior = this.byOwner.get(ownerKey);
    if (prior) {
      this.closeConnection(prior, VOICE_WS_CLOSE_REPLACED, "replaced", false);
    }

    // Complete RFC 6455 handshake before decoupling timeouts & flood slots.
    const accept = computeWebSocketAccept(wsKey);
    const responseLines = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      ...(negotiatedProtocol ? [`Sec-WebSocket-Protocol: ${negotiatedProtocol}`] : []),
      "",
      "",
    ];
    try {
      socket.write(responseLines.join("\r\n"));
    } catch {
      socket.destroy();
      return;
    }

    // Decouple from HTTP idle/request timeouts & unauthenticated DOOR_PLACES_PER_ADDRESS slots.
    const netSock = socket as Socket;
    if (typeof netSock.setTimeout === "function") netSock.setTimeout(0);
    if (typeof netSock.setNoDelay === "function") netSock.setNoDelay(true);
    if (typeof netSock.setKeepAlive === "function") netSock.setKeepAlive(true, 15_000);
    this.opts.onUpgraded?.(socket);

    const defaultRawMode = negotiatedProtocol !== VOICE_WS_PROTOCOL;
    const conn: ActiveVoiceConnection = {
      id: randomUUID(),
      device,
      ownerKey,
      session,
      socket,
      decoder: new WsFrameDecoder({
        maxFrameBytes: this.maxFrameBytes(),
        requireMasked: true,
      }),
      heartbeat: null,
      awaitingPong: false,
      closed: false,
      turnId: randomUUID(),
      codec: "opus",
      sampleRate: 48_000,
      frameMs: 20,
      defaultRawMode,
      rawMode: defaultRawMode,
      replyFormat: replyFormatFor({}, {
        codec: "opus",
        sampleRate: 48_000,
        rawMode: defaultRawMode,
      }),
      frames: [],
      turnBytes: 0,
      toldFull: false,
      nextSeq: 0,
      outSeq: 0,
      activeTurnAbort: null,
      activeTurnId: null,
    };

    this.byOwner.set(ownerKey, conn);
    this.connections.add(conn);

    // 20 s ping/pong heartbeat + live session verification.
    conn.heartbeat = setInterval(() => {
      if (conn.closed) return;
      if (this.opts.isHandsOff()) {
        this.closeConnection(conn, VOICE_WS_CLOSE_HANDS_OFF, "hands-off", true);
        return;
      }
      if (!this.opts.isSessionAlive(conn.device.id, conn.session)) {
        this.closeConnection(conn, VOICE_WS_CLOSE_UNAUTHORIZED, "signed-out", true);
        return;
      }
      if (conn.awaitingPong) {
        this.closeConnection(conn, VOICE_WS_CLOSE_GOING_AWAY, "heartbeat-timeout", true);
        return;
      }
      conn.awaitingPong = true;
      this.sendRawFrame(conn, encodeWsFrame(0x9, Buffer.from("ping")));
    }, this.heartbeatMs());
    conn.heartbeat.unref();

    socket.on("data", (chunk: Buffer) => {
      this.onData(conn, chunk);
    });
    socket.once("close", () => this.cleanupConnection(conn));
    socket.once("end", () => this.cleanupConnection(conn));

    // Send initial `hello` with protocol negotiation metadata + optional GameWatch CPU lane notice.
    const gameActive = this.opts.isGameActive();
    const lane: VoiceStreamLane = gameActive ? "cpu_fast" : "default";
    this.sendJson(conn, {
      type: "hello",
      device: device.name,
      deviceId: device.id,
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      minCompanionProtocolVersion: MIN_COMPANION_PROTOCOL_VERSION,
      capabilities: [...COMPANION_CAPABILITIES],
      maxFrameBytes: this.maxFrameBytes(),
      heartbeatMs: this.heartbeatMs(),
      lane,
      auth: {
        authSource: "remote_voice",
        voiceDerivedProfile: true,
        audioTaint: true,
      },
    });
    if (gameActive) {
      this.sendJson(conn, {
        type: "lane",
        lane: "cpu_fast",
        reason: "game_mode",
        preferZeroVramTts: true,
      });
    }

    if (head.length > 0) {
      this.onData(conn, head);
    }
  }

  /**
   * Immediately closes and destroys ALL active voice WebSocket streams (`< 50 ms` guarantee).
   * Used by `handsOff` hard-stop and `Station.stop()`.
   */
  dropAll(reason = "hands-off", closeCode?: number): number {
    const code =
      closeCode ??
      (reason === "hands-off"
        ? VOICE_WS_CLOSE_HANDS_OFF
        : reason === "revoked"
          ? VOICE_WS_CLOSE_UNAUTHORIZED
          : VOICE_WS_CLOSE_GOING_AWAY);
    const list = [...this.connections];
    for (const conn of list) {
      this.closeConnection(conn, code, reason, true);
    }
    return list.length;
  }

  /**
   * Immediately closes and destroys all active voice streams belonging to `deviceId`.
   */
  dropDevice(deviceId: string, reason = "revoked", closeCode = VOICE_WS_CLOSE_UNAUTHORIZED): number {
    let dropped = 0;
    for (const conn of [...this.connections]) {
      if (conn.device.id === deviceId) {
        this.closeConnection(conn, closeCode, reason, true);
        dropped += 1;
      }
    }
    return dropped;
  }

  private onData(conn: ActiveVoiceConnection, chunk: Buffer): void {
    if (conn.closed) return;
    if (this.opts.isHandsOff()) {
      this.closeConnection(conn, VOICE_WS_CLOSE_HANDS_OFF, "hands-off", true);
      return;
    }
    const { messages, error } = conn.decoder.push(chunk);
    for (const msg of messages) {
      if (conn.closed) return;
      this.handleMessage(conn, msg);
    }
    if (error && !conn.closed) {
      this.closeConnection(conn, error.code, error.reason, false);
    }
  }

  private handleMessage(conn: ActiveVoiceConnection, msg: DecodedWsMessage): void {
    if (msg.opcode === 0x8) {
      // Client Close frame: echo close and tear down cleanly.
      const code = msg.payload.length >= 2 ? msg.payload.readUInt16BE(0) : VOICE_WS_CLOSE_NORMAL;
      this.closeConnection(conn, code, "", false);
      return;
    }
    if (msg.opcode === 0x9) {
      // Client Ping -> immediate Pong carrying exact payload.
      this.sendRawFrame(conn, encodeWsFrame(0xa, msg.payload));
      return;
    }
    if (msg.opcode === 0xa) {
      // Client Pong -> clear heartbeat flag.
      conn.awaitingPong = false;
      return;
    }
    if (msg.opcode === 0x2) {
      this.handleBinaryAudioFrame(conn, msg.payload);
      return;
    }
    if (msg.opcode === 0x1) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(msg.payload.toString("utf8"));
      } catch {
        this.sendJson(conn, { type: "error", error: "Malformed JSON control message." });
        return;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        this.sendJson(conn, { type: "error", error: "Control message must be a JSON object." });
        return;
      }
      this.handleControlMessage(conn, parsed as Record<string, unknown>);
    }
  }

  private handleBinaryAudioFrame(conn: ActiveVoiceConnection, payload: Buffer): void {
    if (conn.frames.length >= MAX_VOICE_TURN_FRAMES || conn.turnBytes + payload.length > MAX_VOICE_TURN_AUDIO_BYTES) {
      if (conn.toldFull) return;
      conn.toldFull = true;
      this.sendJson(conn, {
        type: "error",
        code: "utterance-too-long",
        turnId: conn.turnId,
        error: "She can listen for one minute at a time.",
      });
      return;
    }
    const frame = decodeVoiceAudioFrame(
      payload,
      conn.codec,
      conn.nextSeq,
      conn.rawMode,
      this.now(),
    );
    conn.nextSeq = (conn.nextSeq + 1) & 0xffff;
    conn.frames.push(frame);
    conn.turnBytes += frame.payload.length;
    this.opts.onFrame?.(frame, {
      device: conn.device,
      turnId: conn.turnId,
      codec: conn.codec,
      sampleRate: conn.sampleRate,
      frameMs: conn.frameMs,
    });
  }

  private handleControlMessage(conn: ActiveVoiceConnection, msg: Record<string, unknown>): void {
    const type = typeof msg["type"] === "string" ? msg["type"].trim() : "";

    if (type === "ping") {
      this.sendJson(conn, {
        type: "pong",
        ts: this.now(),
        ...(msg["seq"] !== undefined ? { seq: msg["seq"] } : {}),
      });
      return;
    }

    if (type === "interrupt") {
      const turnId =
        typeof msg["turnId"] === "string" && msg["turnId"].trim()
          ? msg["turnId"].trim()
          : (conn.activeTurnId ?? conn.turnId);
      const reason =
        typeof msg["reason"] === "string" && msg["reason"].trim()
          ? msg["reason"].trim().slice(0, 80)
          : "barge-in";
      if (conn.activeTurnAbort && !conn.activeTurnAbort.signal.aborted) {
        conn.activeTurnAbort.abort(reason);
      }
      conn.activeTurnAbort = null;
      conn.activeTurnId = null;
      this.sendJson(conn, {
        type: "interrupted",
        turnId,
        reason,
        atMs: this.now(),
      });
      return;
    }

    if (type === "start") {
      // Starting a fresh utterance interrupts any in-flight reply stream cleanly.
      if (conn.activeTurnAbort && !conn.activeTurnAbort.signal.aborted) {
        conn.activeTurnAbort.abort("new-turn");
      }
      conn.activeTurnAbort = null;
      conn.activeTurnId = null;

      const rawCodec = msg["codec"];
      const codec: VoiceStreamCodec = rawCodec === "pcm16" ? "pcm16" : "opus";
      const rawRate = msg["sampleRate"];
      const sampleRate: VoiceStreamSampleRate =
        rawRate === 16_000 ? 16_000 : rawRate === 48_000 ? 48_000 : codec === "pcm16" ? 16_000 : 48_000;
      const rawFrameMs = msg["frameMs"];
      const frameMs =
        typeof rawFrameMs === "number" && Number.isFinite(rawFrameMs)
          ? Math.max(10, Math.min(60, Math.trunc(rawFrameMs)))
          : 20;
      const rawTurnId = msg["turnId"];
      conn.turnId =
        typeof rawTurnId === "string" && rawTurnId.trim().length > 0 && rawTurnId.trim().length <= 64
          ? rawTurnId.trim()
          : randomUUID();
      conn.codec = codec;
      conn.sampleRate = sampleRate;
      conn.frameMs = frameMs;
      const rawFlag = msg["raw"];
      const framing = typeof msg["framing"] === "string" ? msg["framing"].trim().toLowerCase() : "";
      if (rawFlag === true || framing === "raw") {
        conn.rawMode = true;
      } else if (rawFlag === false || framing === "framed") {
        conn.rawMode = false;
      } else {
        conn.rawMode = conn.defaultRawMode;
      }
      conn.replyFormat = replyFormatFor(msg, conn);
      conn.frames = [];
      conn.turnBytes = 0;
      conn.toldFull = false;
      conn.nextSeq = 0;
      conn.outSeq = 0;

      const gameActive = this.opts.isGameActive();
      const lane: VoiceStreamLane = gameActive ? "cpu_fast" : "default";
      if (gameActive) {
        this.sendJson(conn, {
          type: "lane",
          lane: "cpu_fast",
          reason: "game_mode",
          preferZeroVramTts: true,
        });
      }
      this.sendJson(conn, {
        type: "started",
        turnId: conn.turnId,
        codec: conn.codec,
        sampleRate: conn.sampleRate,
        frameMs: conn.frameMs,
        raw: conn.rawMode,
        framing: conn.rawMode ? "raw" : "framed",
        ...(conn.replyFormat
          ? {
              replyCodec: conn.replyFormat.codec,
              replySampleRate: conn.replyFormat.sampleRate,
            }
          : {}),
        lane,
      });
      return;
    }

    if (type === "end") {
      if (this.opts.isHandsOff()) {
        this.closeConnection(conn, VOICE_WS_CLOSE_HANDS_OFF, "hands-off", true);
        return;
      }
      if (!this.opts.isSessionAlive(conn.device.id, conn.session)) {
        this.closeConnection(conn, VOICE_WS_CLOSE_UNAUTHORIZED, "signed-out", true);
        return;
      }

      const turnId =
        typeof msg["turnId"] === "string" && msg["turnId"].trim()
          ? msg["turnId"].trim().slice(0, 64)
          : conn.turnId;
      const transcript =
        typeof msg["transcript"] === "string" && msg["transcript"].trim().length > 0
          ? msg["transcript"].trim().slice(0, 2000)
          : undefined;
      const frames = conn.frames;
      const codec = conn.codec;
      const sampleRate = conn.sampleRate;
      const frameMs = conn.frameMs;
      const rawMode = conn.rawMode;
      const replyFormat = conn.replyFormat;
      conn.frames = [];
      conn.turnBytes = 0;
      conn.toldFull = false;
      conn.turnId = randomUUID();

      if (conn.activeTurnAbort && !conn.activeTurnAbort.signal.aborted) {
        conn.activeTurnAbort.abort("superseded");
      }
      const controller = new AbortController();
      conn.activeTurnAbort = controller;
      conn.activeTurnId = turnId;

      const gameActive = this.opts.isGameActive();
      const lane: VoiceStreamLane = gameActive ? "cpu_fast" : "default";
      if (gameActive) {
        this.sendJson(conn, {
          type: "lane",
          lane: "cpu_fast",
          reason: "game_mode",
          preferZeroVramTts: true,
        });
      }

      const auth = createRemoteVoiceAuthContext();
      const ctx: VoiceStreamTurnContext = {
        turnId,
        device: conn.device,
        codec,
        sampleRate,
        frameMs,
        rawMode,
        frames,
        ...(transcript !== undefined ? { transcript } : {}),
        signal: controller.signal,
        lane,
        preferZeroVramTts: gameActive,
        replyFormat,
        auth,
        sendAudioChunk: (chunk, chunkOpts) => {
          if (conn.closed || controller.signal.aborted) return false;
          const rawBuf = Buffer.isBuffer(chunk)
            ? chunk
            : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          const sendRaw = chunkOpts?.raw ?? rawMode;
          const outPayload = sendRaw
            ? rawBuf
            : encodeVoiceAudioFrame(
                chunkOpts?.codec ?? codec,
                chunkOpts?.seq ?? conn.outSeq++,
                rawBuf,
              );
          return this.sendBinary(conn, outPayload);
        },
        sendEvent: (event) => {
          if (conn.closed || controller.signal.aborted) return false;
          return this.sendJson(conn, event);
        },
      };

      void this.runTurn(conn, controller, ctx);
      return;
    }

    this.sendJson(conn, { type: "error", error: `Unknown voice stream command "${type}".` });
  }

  private async runTurn(
    conn: ActiveVoiceConnection,
    controller: AbortController,
    ctx: VoiceStreamTurnContext,
  ): Promise<void> {
    try {
      const result = await this.opts.onTurn(ctx);
      if (conn.closed || controller.signal.aborted) return;
      if (result?.transcript) {
        this.sendJson(conn, {
          type: "transcript",
          turnId: ctx.turnId,
          transcript: result.transcript,
        });
      }
      const replyCodec = result?.codec ?? ctx.codec;
      // A framed client reads the codec on each frame. A raw one decodes everything as what
      // `started` named, or as Opus when it was named nothing.
      const understood = !ctx.rawMode || replyCodec === (ctx.replyFormat?.codec ?? "opus");
      if (result?.audioChunks && understood) {
        const bytesPerMs = ((ctx.replyFormat?.sampleRate ?? ctx.sampleRate) * 2) / 1000;
        let heardUntil = 0;
        for await (const chunk of result.audioChunks) {
          if (conn.closed || controller.signal.aborted) return;
          const earlyMs = heardUntil - performance.now() - VOICE_REPLY_AHEAD_MS;
          await this.roomFor(conn, earlyMs, controller.signal);
          if (!ctx.sendAudioChunk(chunk, { codec: replyCodec })) return;
          const lengthMs = replyCodec === "pcm16" ? chunk.byteLength / bytesPerMs : ctx.frameMs;
          heardUntil = Math.max(performance.now(), heardUntil) + lengthMs;
        }
      }
      if (conn.closed || controller.signal.aborted) return;
      this.sendJson(conn, {
        type: "reply-end",
        turnId: ctx.turnId,
        ...(result?.transcript !== undefined ? { transcript: result.transcript } : {}),
        ...(result?.reply !== undefined ? { reply: result.reply } : {}),
        lane: ctx.lane,
        preferZeroVramTts: ctx.preferZeroVramTts,
        auth: {
          authSource: ctx.auth.authSource,
          voiceDerivedProfile: ctx.auth.voiceDerivedProfile,
          audioTaint: ctx.auth.audioTaint,
        },
      });
    } catch (error) {
      if (conn.closed || controller.signal.aborted) return;
      this.sendJson(conn, {
        type: "error",
        turnId: ctx.turnId,
        error: error instanceof Error ? error.message : "Voice turn failed.",
      });
    } finally {
      if (conn.activeTurnAbort === controller) {
        conn.activeTurnAbort = null;
        conn.activeTurnId = null;
      }
    }
  }

  /**
   * Waits `earlyMs`, and until the phone took most of what was sent before. A reply can be made
   * far faster than it is heard, and a slow connection is no reason to end the call.
   */
  private async roomFor(
    conn: ActiveVoiceConnection,
    earlyMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (earlyMs > 0) await waitOrAbort(earlyMs, signal);
    const waiting = (): boolean =>
      !conn.closed && !signal.aborted && conn.socket.writableLength > REPLY_OUTBOUND_BYTES;
    for (let waited = 0; waiting(); waited += 20) {
      if (waited >= REPLY_STALLED_MS) {
        this.closeConnection(conn, VOICE_WS_CLOSE_BACKPRESSURE, "backpressure", true);
        return;
      }
      await waitOrAbort(20, signal);
    }
  }

  private sendJson(conn: ActiveVoiceConnection, body: Record<string, unknown>): boolean {
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    return this.sendRawFrame(conn, encodeWsFrame(0x1, payload));
  }

  private sendBinary(conn: ActiveVoiceConnection, payload: Buffer): boolean {
    return this.sendRawFrame(conn, encodeWsFrame(0x2, payload));
  }

  private sendRawFrame(conn: ActiveVoiceConnection, frame: Buffer): boolean {
    if (conn.closed || conn.socket.destroyed || !conn.socket.writable) return false;
    // Enforce strict bounded outbound backpressure so stalled peers never grow memory unboundedly.
    if (conn.socket.writableLength + frame.length > this.maxOutboundBytes()) {
      this.closeConnection(conn, VOICE_WS_CLOSE_BACKPRESSURE, "backpressure", true);
      return false;
    }
    try {
      conn.socket.write(frame);
      return true;
    } catch {
      this.cleanupConnection(conn);
      return false;
    }
  }

  private closeConnection(
    conn: ActiveVoiceConnection,
    code: number,
    reason: string,
    immediate: boolean,
  ): void {
    if (conn.closed) return;
    conn.closed = true;
    this.detachConnection(conn);
    if (conn.activeTurnAbort && !conn.activeTurnAbort.signal.aborted) {
      conn.activeTurnAbort.abort(reason || "closed");
    }
    conn.activeTurnAbort = null;
    conn.activeTurnId = null;

    if (conn.socket.destroyed) return;
    const closeFrame = encodeWsCloseFrame(code, reason, false);
    if (immediate) {
      // Flush the close frame and destroy immediately (with a 10 ms hard cap for stalled peers),
      // ensuring guaranteed < 50 ms socket teardown on handsOff / revoke.
      try {
        conn.socket.write(closeFrame, () => {
          if (!conn.socket.destroyed) conn.socket.destroy();
        });
      } catch {
        conn.socket.destroy();
        return;
      }
      const killTimer = setTimeout(() => {
        if (!conn.socket.destroyed) conn.socket.destroy();
      }, 10);
      killTimer.unref();
      return;
    }

    try {
      conn.socket.end(closeFrame);
    } catch {
      conn.socket.destroy();
      return;
    }
    const graceTimer = setTimeout(() => {
      if (!conn.socket.destroyed) conn.socket.destroy();
    }, 35);
    graceTimer.unref();
  }

  private detachConnection(conn: ActiveVoiceConnection): void {
    this.connections.delete(conn);
    if (this.byOwner.get(conn.ownerKey) === conn) {
      this.byOwner.delete(conn.ownerKey);
    }
    if (conn.heartbeat) {
      clearInterval(conn.heartbeat);
      conn.heartbeat = null;
    }
  }

  private cleanupConnection(conn: ActiveVoiceConnection): void {
    if (conn.closed) {
      this.detachConnection(conn);
      return;
    }
    conn.closed = true;
    this.detachConnection(conn);
    if (conn.activeTurnAbort && !conn.activeTurnAbort.signal.aborted) {
      conn.activeTurnAbort.abort("disconnected");
    }
    conn.activeTurnAbort = null;
    conn.activeTurnId = null;
  }
}

/**
 * Static browser AudioWorkletProcessor served at `GET /audio-worklet.js`.
 * Resamples mic input cleanly and emits 20 ms PCM16 frames over `MessagePort`
 * with transferable `ArrayBuffer`s — replacing deprecated `ScriptProcessorNode`.
 */
export const AUDIO_WORKLET_SCRIPT = [
  '"use strict";',
  "class AstraPcm16Processor extends AudioWorkletProcessor {",
  "  constructor(options) {",
  "    super();",
  "    const opts = (options && options.processorOptions) || {};",
  "    const requestedRate = Number(opts.targetSampleRate);",
  "    this._targetRate = requestedRate === 48000 ? 48000 : 16000;",
  "    const requestedMs = Number(opts.frameMs);",
  "    this._frameMs = Number.isFinite(requestedMs) && requestedMs >= 10 && requestedMs <= 60 ? Math.trunc(requestedMs) : 20;",
  "    this._frameSamples = Math.max(1, Math.round((this._targetRate * this._frameMs) / 1000));",
  "    this._pending = new Int16Array(this._frameSamples);",
  "    this._filled = 0;",
  "    this._seq = 0;",
  "    this._phase = 0;",
  "    this._stopped = false;",
  "    this.port.onmessage = (event) => {",
  "      const data = event && event.data;",
  "      if (!data || typeof data !== 'object') return;",
  "      if (data.type === 'flush') {",
  "        this._flushRemaining();",
  "      } else if (data.type === 'stop') {",
  "        this._flushRemaining();",
  "        this._stopped = true;",
  "      }",
  "    };",
  "  }",
  "",
  "  _emitFrame(pcm16) {",
  "    const seq = this._seq & 0xff;",
  "    this._seq = (this._seq + 1) & 0xffff;",
  "    this.port.postMessage(",
  "      {",
  "        type: 'pcm16-frame',",
  "        seq,",
  "        sampleRate: this._targetRate,",
  "        frameMs: this._frameMs,",
  "        buffer: pcm16.buffer,",
  "      },",
  "      [pcm16.buffer],",
  "    );",
  "  }",
  "",
  "  _flushRemaining() {",
  "    if (this._filled <= 0) return;",
  "    const out = new Int16Array(this._filled);",
  "    out.set(this._pending.subarray(0, this._filled));",
  "    this._filled = 0;",
  "    this._emitFrame(out);",
  "  }",
  "",
  "  process(inputs) {",
  "    if (this._stopped) return false;",
  "    const input = inputs && inputs[0] && inputs[0][0];",
  "    if (!input || input.length === 0) return true;",
  "    const inRate = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000;",
  "    const step = inRate / this._targetRate;",
  "    let pos = this._phase;",
  "    while (pos < input.length) {",
  "      const i0 = Math.floor(pos);",
  "      const i1 = Math.min(input.length - 1, i0 + 1);",
  "      const frac = pos - i0;",
  "      const sample = input[i0] + (input[i1] - input[i0]) * frac;",
  "      const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;",
  "      this._pending[this._filled] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);",
  "      this._filled += 1;",
  "      if (this._filled >= this._frameSamples) {",
  "        const frame = this._pending;",
  "        this._pending = new Int16Array(this._frameSamples);",
  "        this._filled = 0;",
  "        this._emitFrame(frame);",
  "      }",
  "      pos += step;",
  "    }",
  "    this._phase = pos - input.length;",
  "    return true;",
  "  }",
  "}",
  'registerProcessor("astra-pcm16-processor", AstraPcm16Processor);',
  "",
].join("\n");
