import { createHash, createHmac } from "node:crypto";
import { lstatSync, type Stats } from "node:fs";
import { chmod, mkdir, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { zeroBuffer } from "../../core/secrets.ts";
import {
  constantTimeTokenMatch,
  DaemonAlreadyActiveError,
  DaemonNotRunningError,
  missingOnDisk,
  probeSocketActive,
} from "./protocol.ts";

/** Socket security and path-normalization callbacks injected by `src/daemon/ipcServer.ts`. */
export interface BinaryAudioSocketDeps {
  normalizeIpcSocketPath: (socketPath: string, platform?: NodeJS.Platform) => string;
  assertSafePosixSocketParent: (dir: string, expectedUid?: number) => void;
  assertSafePosixSocket: (socketPath: string, expectedUid?: number) => void;
  resolveCurrentWindowsUserSid: () => string;
  verifyWindowsPipeServerOwner: (pipePath: string, expectedSid: string) => Promise<void>;
}

// ============================================================================
// Dedicated Length-Prefixed Binary Audio Plane (Dual-Plane IPC)
// ============================================================================

export const BINARY_AUDIO_MAGIC = Buffer.from([0x41, 0x53, 0x41, 0x55]); // "ASAU"
export const BINARY_AUDIO_VERSION = 1;
export const BINARY_AUDIO_HEADER_BYTES = 24;
export const MAX_BINARY_AUDIO_FRAME_BYTES = 256 * 1024; // 256 KiB per frame
export const DEFAULT_MAX_BINARY_AUDIO_BUFFER_BYTES = 1024 * 1024; // 1 MiB decoder cap
export const DEFAULT_MAX_BINARY_AUDIO_QUEUE_BYTES = 512 * 1024; // 512 KiB write backpressure cap

export const BinaryAudioFrameKind = {
  AUTH: 0x01,
  AUTH_OK: 0x02,
  AUTH_ERR: 0x03,
  MIC_PCM: 0x10,
  TTS_PCM: 0x11,
  STREAM_END: 0x12,
  HANDS_OFF: 0x13,
} as const;

export type BinaryAudioFrameKindValue =
  (typeof BinaryAudioFrameKind)[keyof typeof BinaryAudioFrameKind];

const VALID_BINARY_AUDIO_KINDS = new Set<number>(Object.values(BinaryAudioFrameKind));

export const BinaryAudioFrameFlags = {
  NONE: 0,
  FINAL: 1 << 0,
  BARGE_IN: 1 << 1,
  FLOAT32: 1 << 2,
} as const;

export interface BinaryAudioFrame {
  kind: BinaryAudioFrameKindValue;
  streamId: number;
  sequence: number;
  sampleRate: number;
  channels: number;
  flags?: number;
  payload: Buffer;
}

/**
 * Derives a domain-separated session token for the binary audio socket/pipe from the
 * control-plane daemon token so no second token file is written to disk.
 */
export function deriveBinaryAudioToken(controlToken: string): string {
  if (!controlToken || controlToken.trim().length === 0) {
    throw new Error("deriveBinaryAudioToken requires a non-empty control plane token.");
  }
  return createHmac("sha256", controlToken)
    .update("astranavi-binary-audio:v1")
    .digest("hex");
}

/**
 * Derives the local UDS / Windows Named Pipe endpoint for the dedicated `BinaryAudioPlane`
 * from the daemon's control-plane socket/pipe path.
 */
export function resolveDaemonAudioSocketPathWith(
  controlSocketPath: string,
  platform: NodeJS.Platform,
  normalizeSocketPath: (socketPath: string, platform?: NodeJS.Platform) => string,
): string {
  const trimmed = controlSocketPath.trim();
  if (platform === "win32") {
    const hash = createHash("sha256")
      .update(trimmed.toLowerCase())
      .digest("hex")
      .slice(0, 20);
    return `\\\\.\\pipe\\astranavi-audio-${hash}`;
  }
  const base = trimmed.endsWith(".sock")
    ? `${trimmed.slice(0, -5)}.audio.sock`
    : `${trimmed}.audio.sock`;
  return normalizeSocketPath(base, platform);
}

/**
 * Encodes a binary audio frame into a compact 24-byte length-prefixed packet:
 *   [0..3]   "ASAU" magic
 *   [4]      protocol version (1)
 *   [5]      frame kind (`BinaryAudioFrameKind`)
 *   [6]      channel count (uint8)
 *   [7]      flags bitmask (uint8)
 *   [8..11]  streamId (uint32be)
 *   [12..15] sequence (uint32be)
 *   [16..19] sampleRate (uint32be)
 *   [20..23] payloadLength (uint32be)
 *   [24..]   raw PCM / control payload bytes
 */
export function encodeBinaryAudioFrame(frame: BinaryAudioFrame): Buffer {
  if (!VALID_BINARY_AUDIO_KINDS.has(frame.kind)) {
    throw new Error(`Invalid binary audio frame kind: 0x${frame.kind.toString(16)}`);
  }
  const payload = frame.payload;
  if (payload.length > MAX_BINARY_AUDIO_FRAME_BYTES) {
    throw new Error(
      `Binary audio payload (${payload.length} B) exceeds ${MAX_BINARY_AUDIO_FRAME_BYTES} B limit.`,
    );
  }
  const channels = frame.channels & 0xff;
  const flags = (frame.flags ?? BinaryAudioFrameFlags.NONE) & 0xff;
  const out = Buffer.allocUnsafe(BINARY_AUDIO_HEADER_BYTES + payload.length);
  BINARY_AUDIO_MAGIC.copy(out, 0);
  out.writeUInt8(BINARY_AUDIO_VERSION, 4);
  out.writeUInt8(frame.kind, 5);
  out.writeUInt8(channels, 6);
  out.writeUInt8(flags, 7);
  out.writeUInt32BE(frame.streamId >>> 0, 8);
  out.writeUInt32BE(frame.sequence >>> 0, 12);
  out.writeUInt32BE(frame.sampleRate >>> 0, 16);
  out.writeUInt32BE(payload.length >>> 0, 20);
  if (payload.length > 0) {
    payload.copy(out, BINARY_AUDIO_HEADER_BYTES);
  }
  return out;
}

/**
 * Incremental streaming decoder for length-prefixed binary audio frames.
 * Handles arbitrary stream chunk boundaries and zeroes all buffered RAM on reset/close/error.
 */
export class BinaryAudioFrameDecoder {
  private readonly maxBufferedBytes: number;
  private buffer: Buffer = Buffer.alloc(0);

  constructor(options: { maxBufferedBytes?: number } = {}) {
    this.maxBufferedBytes = Math.max(
      BINARY_AUDIO_HEADER_BYTES + MAX_BINARY_AUDIO_FRAME_BYTES,
      options.maxBufferedBytes ?? DEFAULT_MAX_BINARY_AUDIO_BUFFER_BYTES,
    );
  }

  getBufferedBytes(): number {
    return this.buffer.length;
  }

  /** Overwrites all retained decoder RAM with zeros and resets buffered length to 0. */
  zeroAndReset(): void {
    zeroBuffer(this.buffer);
    this.buffer = Buffer.alloc(0);
  }

  push(chunk: Uint8Array): BinaryAudioFrame[] {
    if (chunk.byteLength === 0) return [];
    const nextLen = this.buffer.length + chunk.byteLength;
    if (nextLen > this.maxBufferedBytes) {
      this.zeroAndReset();
      throw new Error(
        `Binary audio stream exceeded ${this.maxBufferedBytes} B decoder buffer cap.`,
      );
    }

    const combined = Buffer.allocUnsafe(nextLen);
    if (this.buffer.length > 0) {
      this.buffer.copy(combined, 0);
      zeroBuffer(this.buffer);
    }
    Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).copy(
      combined,
      this.buffer.length,
    );
    this.buffer = combined;

    const frames: BinaryAudioFrame[] = [];
    let offset = 0;

    try {
      while (this.buffer.length - offset >= BINARY_AUDIO_HEADER_BYTES) {
        if (
          this.buffer[offset] !== BINARY_AUDIO_MAGIC[0] ||
          this.buffer[offset + 1] !== BINARY_AUDIO_MAGIC[1] ||
          this.buffer[offset + 2] !== BINARY_AUDIO_MAGIC[2] ||
          this.buffer[offset + 3] !== BINARY_AUDIO_MAGIC[3]
        ) {
          throw new Error("Invalid binary audio frame magic.");
        }
        const version = this.buffer.readUInt8(offset + 4);
        if (version !== BINARY_AUDIO_VERSION) {
          throw new Error(`Unsupported binary audio frame version: ${version}`);
        }
        const kind = this.buffer.readUInt8(offset + 5);
        if (!VALID_BINARY_AUDIO_KINDS.has(kind)) {
          throw new Error(`Invalid binary audio frame kind: 0x${kind.toString(16)}`);
        }
        const channels = this.buffer.readUInt8(offset + 6);
        const flags = this.buffer.readUInt8(offset + 7);
        const streamId = this.buffer.readUInt32BE(offset + 8);
        const sequence = this.buffer.readUInt32BE(offset + 12);
        const sampleRate = this.buffer.readUInt32BE(offset + 16);
        const payloadLength = this.buffer.readUInt32BE(offset + 20);
        if (payloadLength > MAX_BINARY_AUDIO_FRAME_BYTES) {
          throw new Error(
            `Binary audio payload (${payloadLength} B) exceeds ${MAX_BINARY_AUDIO_FRAME_BYTES} B limit.`,
          );
        }
        const frameEnd = offset + BINARY_AUDIO_HEADER_BYTES + payloadLength;
        if (this.buffer.length < frameEnd) {
          break;
        }
        const payload = Buffer.allocUnsafe(payloadLength);
        if (payloadLength > 0) {
          this.buffer.copy(payload, 0, offset + BINARY_AUDIO_HEADER_BYTES, frameEnd);
        }
        frames.push({
          kind: kind as BinaryAudioFrameKindValue,
          streamId,
          sequence,
          sampleRate,
          channels,
          flags,
          payload,
        });
        offset = frameEnd;
      }
    } catch (error) {
      for (const f of frames) zeroBuffer(f.payload);
      this.zeroAndReset();
      throw error;
    }

    if (offset > 0) {
      const remaining = this.buffer.length - offset;
      if (remaining === 0) {
        zeroBuffer(this.buffer);
        this.buffer = Buffer.alloc(0);
      } else {
        const tail = Buffer.allocUnsafe(remaining);
        this.buffer.copy(tail, 0, offset);
        zeroBuffer(this.buffer);
        this.buffer = tail;
      }
    }

    return frames;
  }
}

export interface BinaryAudioPlaneServerOptions {
  socketPath: string;
  /** Daemon control-plane session token (domain-separated via HMAC-SHA256 for binary audio). */
  token: string;
  authTimeoutMs?: number;
  maxPendingWriteBytes?: number;
}

interface AudioServerConnection {
  socket: Socket;
  authenticated: boolean;
  decoder: BinaryAudioFrameDecoder;
  authTimer: ReturnType<typeof setTimeout>;
}

/**
 * Authenticated local binary stream server (`BinaryAudioPlaneServer`) carrying raw
 * length-prefixed STT/TTS PCM frames outside the 1 MiB NDJSON control plane.
 * Enforces POSIX UID/0600 ownership, constant-time session-token AUTH frame handshake,
 * bounded backpressure, and unconditional RAM buffer zeroing on close or hands-off.
 */
export class BinaryAudioPlaneServerBase {
  readonly socketPath: string;
  private readonly socketDeps: BinaryAudioSocketDeps;
  private readonly expectedAudioToken: string;
  private readonly authTimeoutMs: number;
  private readonly maxPendingWriteBytes: number;
  private server: Server | null = null;
  private readonly connections = new Map<Socket, AudioServerConnection>();
  private readonly frameListeners = new Set<(frame: BinaryAudioFrame, socket: Socket) => void>();
  private readonly trackedBuffers = new Set<Buffer>();
  private handsOff = false;
  private droppedFrames = 0;

  constructor(options: BinaryAudioPlaneServerOptions, socketDeps: BinaryAudioSocketDeps) {
    this.socketDeps = socketDeps;
    this.socketPath = socketDeps.normalizeIpcSocketPath(options.socketPath);
    this.expectedAudioToken = deriveBinaryAudioToken(options.token);
    this.authTimeoutMs = Math.max(250, options.authTimeoutMs ?? 5_000);
    this.maxPendingWriteBytes = Math.max(
      4096,
      options.maxPendingWriteBytes ?? DEFAULT_MAX_BINARY_AUDIO_QUEUE_BYTES,
    );
  }

  isRunning(): boolean {
    return this.server !== null;
  }

  isHandsOff(): boolean {
    return this.handsOff;
  }

  getStats(): {
    authenticatedClients: number;
    droppedFrames: number;
    handsOff: boolean;
    bufferedBytes: number;
  } {
    let authenticatedClients = 0;
    let bufferedBytes = 0;
    for (const conn of this.connections.values()) {
      if (conn.authenticated) authenticatedClients += 1;
      bufferedBytes += conn.decoder.getBufferedBytes();
    }
    return {
      authenticatedClients,
      droppedFrames: this.droppedFrames,
      handsOff: this.handsOff,
      bufferedBytes,
    };
  }

  /** Registers an external PCM buffer to be scrubbed on `handsOff` or `stop()`. */
  trackVolatileBuffer(buf: Buffer): () => void {
    this.trackedBuffers.add(buf);
    return () => {
      this.trackedBuffers.delete(buf);
    };
  }

  /** Zeroes every decoder accumulator and tracked PCM buffer in RAM immediately. */
  zeroAllBuffers(): void {
    for (const conn of this.connections.values()) {
      conn.decoder.zeroAndReset();
    }
    for (const buf of this.trackedBuffers) {
      zeroBuffer(buf);
    }
    this.trackedBuffers.clear();
  }

  setHandsOff(off: boolean): void {
    this.handsOff = off;
    if (!off) return;
    const frame = encodeBinaryAudioFrame({
      kind: BinaryAudioFrameKind.HANDS_OFF,
      streamId: 0,
      sequence: 0,
      sampleRate: 0,
      channels: 0,
      payload: Buffer.alloc(0),
    });
    for (const conn of this.connections.values()) {
      if (conn.authenticated && !conn.socket.destroyed && conn.socket.writable) {
        conn.socket.write(Buffer.from(frame));
      }
    }
    zeroBuffer(frame);
    this.zeroAllBuffers();
  }

  onFrame(listener: (frame: BinaryAudioFrame, socket: Socket) => void): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  /**
   * Streams a TTS PCM or STREAM_END frame to connected authenticated audio client(s).
   * Respects `handsOff` and bounded write-queue backpressure, zeroing encoded bytes once flushed.
   */
  sendTtsFrame(
    frame: Omit<BinaryAudioFrame, "kind"> & {
      kind?: typeof BinaryAudioFrameKind.TTS_PCM | typeof BinaryAudioFrameKind.STREAM_END;
    },
    targetSocket?: Socket,
  ): boolean {
    if (this.handsOff) {
      return false;
    }
    const kind = frame.kind ?? BinaryAudioFrameKind.TTS_PCM;
    const encoded = encodeBinaryAudioFrame({ ...frame, kind });
    let sentAny = false;
    const targets = targetSocket
      ? (() => {
          const c = this.connections.get(targetSocket);
          return c ? [c] : [];
        })()
      : [...this.connections.values()];

    for (const conn of targets) {
      if (!conn.authenticated || conn.socket.destroyed || !conn.socket.writable) continue;
      if (conn.socket.writableLength > this.maxPendingWriteBytes) {
        this.droppedFrames += 1;
        continue;
      }
      const wireCopy = Buffer.from(encoded);
      conn.socket.write(wireCopy, () => {
        zeroBuffer(wireCopy);
      });
      sentAny = true;
    }
    zeroBuffer(encoded);
    return sentAny;
  }

  async start(): Promise<void> {
    if (this.server) return;

    if (process.platform !== "win32") {
      const expectedUid = typeof process.getuid === "function" ? process.getuid() : 0;
      const parentDir = dirname(this.socketPath);
      let parentExists: boolean;
      try {
        lstatSync(parentDir);
        parentExists = true;
      } catch {
        parentExists = false;
      }
      if (parentExists) {
        this.socketDeps.assertSafePosixSocketParent(parentDir, expectedUid);
      } else {
        await mkdir(parentDir, { recursive: true, mode: 0o700 });
        this.socketDeps.assertSafePosixSocketParent(parentDir, expectedUid);
      }

      let existingSock: Stats | null;
      try {
        existingSock = lstatSync(this.socketPath);
      } catch {
        existingSock = null;
      }
      if (existingSock) {
        if (existingSock.isSymbolicLink()) {
          throw new Error(`Refusing symlinked binary audio socket path at ${this.socketPath}`);
        }
        if (existingSock.uid !== expectedUid) {
          throw new Error(
            `Binary audio socket path ${this.socketPath} is owned by uid ${existingSock.uid} (expected ${expectedUid})`,
          );
        }
        const alive = await probeSocketActive(this.socketPath);
        if (alive) {
          throw new DaemonAlreadyActiveError(this.socketPath, "socket");
        }
        await unlink(this.socketPath).catch(() => undefined);
      }
    } else {
      const alive = await probeSocketActive(this.socketPath);
      if (alive) {
        throw new DaemonAlreadyActiveError(this.socketPath, "pipe");
      }
    }

    const server = createServer((socket) => this.handleConnection(socket));
    await new Promise<void>((resolveListen, rejectListen) => {
      const onErr = (err: Error): void => {
        server.off("listening", onListen);
        rejectListen(err);
      };
      const onListen = (): void => {
        server.off("error", onErr);
        resolveListen();
      };
      server.once("error", onErr);
      server.once("listening", onListen);
      server.listen(this.socketPath);
    });

    this.server = server;

    if (process.platform !== "win32") {
      const expectedUid = typeof process.getuid === "function" ? process.getuid() : 0;
      await chmod(this.socketPath, 0o600);
      this.socketDeps.assertSafePosixSocket(this.socketPath, expectedUid);
    }
  }

  private handleConnection(socket: Socket): void {
    const decoder = new BinaryAudioFrameDecoder();
    const authTimer = setTimeout(() => {
      const conn = this.connections.get(socket);
      if (conn && !conn.authenticated) {
        conn.decoder.zeroAndReset();
        socket.destroy();
      }
    }, this.authTimeoutMs);

    const conn: AudioServerConnection = {
      socket,
      authenticated: false,
      decoder,
      authTimer,
    };
    this.connections.set(socket, conn);

    const cleanup = (): void => {
      clearTimeout(conn.authTimer);
      conn.decoder.zeroAndReset();
      this.connections.delete(socket);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);

    socket.on("data", (chunk: Buffer) => {
      let frames: BinaryAudioFrame[];
      try {
        frames = conn.decoder.push(chunk);
      } catch {
        zeroBuffer(chunk);
        cleanup();
        socket.destroy();
        return;
      }
      zeroBuffer(chunk);

      for (const frame of frames) {
        if (!conn.authenticated) {
          if (frame.kind !== BinaryAudioFrameKind.AUTH) {
            zeroBuffer(frame.payload);
            const errFrame = encodeBinaryAudioFrame({
              kind: BinaryAudioFrameKind.AUTH_ERR,
              streamId: 0,
              sequence: 0,
              sampleRate: 0,
              channels: 0,
              payload: Buffer.alloc(0),
            });
            socket.end(errFrame, () => zeroBuffer(errFrame));
            cleanup();
            return;
          }
          const provided = frame.payload.toString("utf8");
          zeroBuffer(frame.payload);
          if (!constantTimeTokenMatch(this.expectedAudioToken, provided)) {
            const errFrame = encodeBinaryAudioFrame({
              kind: BinaryAudioFrameKind.AUTH_ERR,
              streamId: 0,
              sequence: 0,
              sampleRate: 0,
              channels: 0,
              payload: Buffer.alloc(0),
            });
            socket.end(errFrame, () => zeroBuffer(errFrame));
            cleanup();
            return;
          }
          conn.authenticated = true;
          clearTimeout(conn.authTimer);
          const okFrame = encodeBinaryAudioFrame({
            kind: BinaryAudioFrameKind.AUTH_OK,
            streamId: 0,
            sequence: 0,
            sampleRate: 0,
            channels: 0,
            payload: Buffer.alloc(0),
          });
          socket.write(okFrame, () => zeroBuffer(okFrame));
          continue;
        }

        if (frame.kind === BinaryAudioFrameKind.HANDS_OFF) {
          zeroBuffer(frame.payload);
          conn.decoder.zeroAndReset();
          for (const listener of this.frameListeners) {
            try {
              listener(frame, socket);
            } catch {
              // Isolate listener errors.
            }
          }
          continue;
        }

        if (this.handsOff && frame.kind === BinaryAudioFrameKind.MIC_PCM) {
          zeroBuffer(frame.payload);
          continue;
        }

        for (const listener of this.frameListeners) {
          try {
            listener(frame, socket);
          } catch {
            // Isolate listener errors.
          }
        }
      }
    });
  }

  async stop(): Promise<void> {
    this.zeroAllBuffers();
    for (const conn of this.connections.values()) {
      clearTimeout(conn.authTimer);
      conn.socket.destroy();
    }
    this.connections.clear();
    this.frameListeners.clear();

    const srv = this.server;
    this.server = null;
    if (srv) {
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    }
    if (process.platform !== "win32") {
      await unlink(this.socketPath).catch(() => undefined);
    }
  }
}

export interface BinaryAudioPlaneClientOptions {
  socketPath: string;
  /** Control-plane session token (derived via `deriveBinaryAudioToken` before sending AUTH). */
  token: string;
  timeoutMs?: number;
  expectedWinSid?: string;
  verifyWindowsPipeOwner?: (pipePath: string, expectedSid: string) => Promise<void>;
  maxPendingWriteBytes?: number;
}

/**
 * Authenticated local binary audio client (`BinaryAudioPlaneClient`) paired with
 * `BinaryAudioPlaneServer`. Enforces POSIX UID/0600 or Windows SID verification BEFORE
 * transmitting the AUTH frame, bounded write backpressure, and RAM zeroing on close/hands-off.
 */
export class BinaryAudioPlaneClientBase {
  readonly socketPath: string;
  private readonly socketDeps: BinaryAudioSocketDeps;
  private audioToken: string;
  private readonly timeoutMs: number;
  private readonly expectedWinSid?: string;
  private readonly verifyWindowsPipeOwnerFn?: (pipePath: string, expectedSid: string) => Promise<void>;
  private readonly maxPendingWriteBytes: number;
  private socket: Socket | null = null;
  private readonly decoder = new BinaryAudioFrameDecoder();
  private readonly frameListeners = new Set<(frame: BinaryAudioFrame) => void>();
  private readonly trackedBuffers = new Set<Buffer>();
  private handsOff = false;
  private droppedFrames = 0;

  constructor(options: BinaryAudioPlaneClientOptions, socketDeps: BinaryAudioSocketDeps) {
    this.socketDeps = socketDeps;
    this.socketPath = socketDeps.normalizeIpcSocketPath(options.socketPath);
    this.audioToken = deriveBinaryAudioToken(options.token);
    this.timeoutMs = Math.max(250, options.timeoutMs ?? 5_000);
    this.expectedWinSid = options.expectedWinSid;
    this.verifyWindowsPipeOwnerFn = options.verifyWindowsPipeOwner;
    this.maxPendingWriteBytes = Math.max(
      4096,
      options.maxPendingWriteBytes ?? DEFAULT_MAX_BINARY_AUDIO_QUEUE_BYTES,
    );
  }

  isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  isHandsOff(): boolean {
    return this.handsOff;
  }

  getStats(): {
    connected: boolean;
    droppedFrames: number;
    handsOff: boolean;
    bufferedBytes: number;
  } {
    return {
      connected: this.isConnected(),
      droppedFrames: this.droppedFrames,
      handsOff: this.handsOff,
      bufferedBytes: this.decoder.getBufferedBytes(),
    };
  }

  trackVolatileBuffer(buf: Buffer): () => void {
    this.trackedBuffers.add(buf);
    return () => {
      this.trackedBuffers.delete(buf);
    };
  }

  zeroAllBuffers(): void {
    this.decoder.zeroAndReset();
    for (const buf of this.trackedBuffers) {
      zeroBuffer(buf);
    }
    this.trackedBuffers.clear();
  }

  setHandsOff(off: boolean): void {
    this.handsOff = off;
    if (!off) return;
    const sock = this.socket;
    if (sock && !sock.destroyed && sock.writable) {
      const frame = encodeBinaryAudioFrame({
        kind: BinaryAudioFrameKind.HANDS_OFF,
        streamId: 0,
        sequence: 0,
        sampleRate: 0,
        channels: 0,
        payload: Buffer.alloc(0),
      });
      sock.write(frame, () => zeroBuffer(frame));
    }
    this.zeroAllBuffers();
  }

  onFrame(listener: (frame: BinaryAudioFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  async connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;

    if (process.platform !== "win32") {
      const expectedUid = typeof process.getuid === "function" ? process.getuid() : 0;
      const parent = dirname(this.socketPath);
      if (missingOnDisk(parent)) throw new DaemonNotRunningError(this.socketPath);
      this.socketDeps.assertSafePosixSocketParent(parent, expectedUid);
      if (missingOnDisk(this.socketPath)) throw new DaemonNotRunningError(this.socketPath);
      this.socketDeps.assertSafePosixSocket(this.socketPath, expectedUid);
    }

    const sock = await new Promise<Socket>((resolveOpen, rejectOpen) => {
      const s = createConnection(this.socketPath);
      const timer = setTimeout(() => {
        s.destroy();
        rejectOpen(new Error(`Timed out connecting to BinaryAudioPlane at ${this.socketPath}`));
      }, this.timeoutMs);
      const onErr = (err: Error): void => {
        clearTimeout(timer);
        s.off("connect", onConnect);
        const code = (err as NodeJS.ErrnoException).code;
        rejectOpen(
          code === "ENOENT" || code === "ECONNREFUSED"
            ? new DaemonNotRunningError(this.socketPath, err)
            : err,
        );
      };
      const onConnect = (): void => {
        clearTimeout(timer);
        s.off("error", onErr);
        s.on("error", () => undefined);
        resolveOpen(s);
      };
      s.once("error", onErr);
      s.once("connect", onConnect);
    });

    try {
      if (process.platform === "win32") {
        const expectedSid = this.expectedWinSid ?? this.socketDeps.resolveCurrentWindowsUserSid();
        const verifier = this.verifyWindowsPipeOwnerFn ?? this.socketDeps.verifyWindowsPipeServerOwner;
        await verifier(this.socketPath, expectedSid);
      }

      await this.authenticateSocket(sock);
    } catch (error) {
      sock.destroy();
      this.zeroAllBuffers();
      throw error;
    }

    this.socket = sock;
    this.attachDataListener(sock);
  }

  private authenticateSocket(sock: Socket): Promise<void> {
    return new Promise<void>((resolveAuth, rejectAuth) => {
      let settled = false;
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.off("data", onData);
        sock.off("close", onClose);
        if (err) rejectAuth(err);
        else resolveAuth();
      };

      const timer = setTimeout(() => {
        finish(new Error("Timed out waiting for BinaryAudioPlane AUTH_OK."));
      }, this.timeoutMs);

      const onClose = (): void => {
        finish(new Error("BinaryAudioPlane closed before completing authentication."));
      };

      const onData = (chunk: Buffer): void => {
        let frames: BinaryAudioFrame[];
        try {
          frames = this.decoder.push(chunk);
        } catch (error) {
          zeroBuffer(chunk);
          finish(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        zeroBuffer(chunk);

        for (let i = 0; i < frames.length; i += 1) {
          const frame = frames[i];
          if (!frame) continue;
          if (!settled) {
            if (frame.kind === BinaryAudioFrameKind.AUTH_OK) {
              zeroBuffer(frame.payload);
              finish();
              // Deliver any frames that arrived in the same packet right after AUTH_OK.
              for (let j = i + 1; j < frames.length; j += 1) {
                const extra = frames[j];
                if (extra) this.dispatchIncomingFrame(extra);
              }
              return;
            }
            zeroBuffer(frame.payload);
            finish(new Error("BinaryAudioPlane rejected authentication."));
            return;
          }
        }
      };

      sock.on("data", onData);
      sock.once("close", onClose);

      const tokenPayload = Buffer.from(this.audioToken, "utf8");
      const authFrame = encodeBinaryAudioFrame({
        kind: BinaryAudioFrameKind.AUTH,
        streamId: 0,
        sequence: 0,
        sampleRate: 0,
        channels: 0,
        payload: tokenPayload,
      });
      zeroBuffer(tokenPayload);
      sock.write(authFrame, () => zeroBuffer(authFrame));
    });
  }

  private attachDataListener(sock: Socket): void {
    sock.on("data", (chunk: Buffer) => {
      let frames: BinaryAudioFrame[];
      try {
        frames = this.decoder.push(chunk);
      } catch {
        zeroBuffer(chunk);
        this.zeroAllBuffers();
        sock.destroy();
        return;
      }
      zeroBuffer(chunk);
      for (const frame of frames) {
        this.dispatchIncomingFrame(frame);
      }
    });

    sock.on("close", () => {
      this.zeroAllBuffers();
      if (this.socket === sock) this.socket = null;
    });
  }

  private dispatchIncomingFrame(frame: BinaryAudioFrame): void {
    if (frame.kind === BinaryAudioFrameKind.HANDS_OFF) {
      zeroBuffer(frame.payload);
      this.handsOff = true;
      this.zeroAllBuffers();
      for (const listener of this.frameListeners) {
        try {
          listener(frame);
        } catch {
          // Isolate listener errors.
        }
      }
      return;
    }

    if (this.handsOff && frame.kind === BinaryAudioFrameKind.TTS_PCM) {
      zeroBuffer(frame.payload);
      return;
    }

    for (const listener of this.frameListeners) {
      try {
        listener(frame);
      } catch {
        // Isolate listener errors.
      }
    }
  }

  /**
   * Sends a raw microphone PCM frame over the dedicated binary plane (never NDJSON base64).
   * Returns `false` if disconnected, `handsOff` is active, or write queue exceeds backpressure cap.
   */
  sendMicPcm(
    pcm: Buffer | Int16Array | Uint8Array,
    meta: {
      streamId: number;
      sequence: number;
      sampleRate: number;
      channels?: number;
      flags?: number;
    },
  ): boolean {
    if (this.handsOff) return false;
    const sock = this.socket;
    if (!sock || sock.destroyed || !sock.writable) return false;
    if (sock.writableLength > this.maxPendingWriteBytes) {
      this.droppedFrames += 1;
      return false;
    }
    const payload = Buffer.isBuffer(pcm)
      ? pcm
      : Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const encoded = encodeBinaryAudioFrame({
      kind: BinaryAudioFrameKind.MIC_PCM,
      streamId: meta.streamId,
      sequence: meta.sequence,
      sampleRate: meta.sampleRate,
      channels: meta.channels ?? 1,
      flags: meta.flags ?? BinaryAudioFrameFlags.NONE,
      payload,
    });
    sock.write(encoded, () => zeroBuffer(encoded));
    return true;
  }

  sendStreamEnd(streamId: number, sequence: number, sampleRate: number): boolean {
    const sock = this.socket;
    if (!sock || sock.destroyed || !sock.writable) return false;
    const encoded = encodeBinaryAudioFrame({
      kind: BinaryAudioFrameKind.STREAM_END,
      streamId,
      sequence,
      sampleRate,
      channels: 0,
      flags: BinaryAudioFrameFlags.FINAL,
      payload: Buffer.alloc(0),
    });
    sock.write(encoded, () => zeroBuffer(encoded));
    return true;
  }

  async close(): Promise<void> {
    this.zeroAllBuffers();
    this.audioToken = "";
    const sock = this.socket;
    this.socket = null;
    if (sock && !sock.destroyed) {
      sock.destroy();
    }
    this.frameListeners.clear();
  }
}
