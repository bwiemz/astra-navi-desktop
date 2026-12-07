import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 4 * 1024 * 1024;

export interface DiscoveredBridgeState {
  port: number;
  token: string;
  pid: number;
  protocolVersion: number;
  host: "127.0.0.1";
  statePath: string;
}

export function candidateStatePaths(overridePath?: string, platform = process.platform): string[] {
  const paths: string[] = [];
  const envOverride = process.env["ASTRA_IDE_BRIDGE_STATE"]?.trim();
  if (envOverride) paths.push(envOverride);
  if (overridePath?.trim()) paths.push(overridePath.trim());

  if (platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"]?.trim();
    const base =
      localAppData && isAbsolute(localAppData)
        ? localAppData
        : join(homedir(), "AppData", "Local");
    paths.push(join(base, "astra-navi", "ide-bridge.json"));
  } else {
    const runtime = process.env["XDG_RUNTIME_DIR"]?.trim();
    if (runtime && isAbsolute(runtime)) {
      paths.push(join(runtime, "astra-navi", "ide-bridge.json"));
    }
    if (platform === "darwin") {
      paths.push(join(homedir(), "Library", "Caches", "astra-navi", "ide-bridge.json"));
    }
    const cache = process.env["XDG_CACHE_HOME"]?.trim();
    const cacheBase = cache && isAbsolute(cache) ? cache : join(homedir(), ".cache");
    paths.push(join(cacheBase, "astra-navi", "ide-bridge.json"));
  }
  return [...new Set(paths)];
}

export async function discoverBridgeState(
  overridePath?: string,
): Promise<DiscoveredBridgeState | null> {
  for (const statePath of candidateStatePaths(overridePath)) {
    try {
      const raw = await readFile(statePath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const port = parsed["port"];
      const token = parsed["token"];
      const pid = parsed["pid"];
      const protocolVersion = parsed["protocolVersion"];
      if (
        typeof port === "number" &&
        Number.isInteger(port) &&
        port >= 1 &&
        port <= 65535 &&
        typeof token === "string" &&
        token.trim().length >= 16 &&
        typeof pid === "number" &&
        Number.isInteger(pid) &&
        pid > 0 &&
        typeof protocolVersion === "number"
      ) {
        return {
          port,
          token,
          pid,
          protocolVersion,
          host: "127.0.0.1",
          statePath,
        };
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

/** Encodes a masked RFC 6455 client-to-server WebSocket frame. */
export function encodeMaskedWsFrame(payload: Buffer, opcode = 0x1): Buffer {
  const len = payload.length;
  const mask = randomBytes(4);
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
  }
  return Buffer.concat([header, masked]);
}

interface ParsedFrame {
  fin: boolean;
  opcode: number;
  data: Buffer;
}

function decodeServerFrames(buf: Buffer): {
  frames: ParsedFrame[];
  rest: Buffer;
  tooBig?: boolean;
} {
  const frames: ParsedFrame[] = [];
  let offset = 0;

  while (buf.length - offset >= 2) {
    const b0 = buf[offset] ?? 0;
    const b1 = buf[offset + 1] ?? 0;
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let pos = offset + 2;

    if (payloadLen === 126) {
      if (buf.length < pos + 2) break;
      payloadLen = buf.readUInt16BE(pos);
      pos += 2;
    } else if (payloadLen === 127) {
      if (buf.length < pos + 8) break;
      const big = buf.readBigUInt64BE(pos);
      if (big > BigInt(MAX_FRAME_BYTES)) {
        return { frames, rest: Buffer.alloc(0), tooBig: true };
      }
      payloadLen = Number(big);
      pos += 8;
    }

    if (payloadLen > MAX_FRAME_BYTES) {
      return { frames, rest: Buffer.alloc(0), tooBig: true };
    }

    const maskLen = masked ? 4 : 0;
    if (buf.length < pos + maskLen + payloadLen) break;
    const mask = masked ? buf.subarray(pos, pos + 4) : null;
    pos += maskLen;

    const data = Buffer.from(buf.subarray(pos, pos + payloadLen));
    if (mask) {
      for (let i = 0; i < data.length; i += 1) {
        data[i] = (data[i] ?? 0) ^ (mask[i % 4] ?? 0);
      }
    }
    frames.push({ fin, opcode, data });
    offset = pos + payloadLen;
  }

  return { frames, rest: buf.subarray(offset) };
}

export type BridgeConnectionState = "disconnected" | "connecting" | "connected";

export interface BridgeClientCallbacks {
  onStateChange(state: BridgeConnectionState, detail?: string): void;
  onWelcome(sessionId: string): void;
  onRpcRequest(method: string, params: Record<string, unknown>, requestId?: string): Promise<unknown>;
  onNotification?(method: string, params: Record<string, unknown>): void;
  onLog(message: string): void;
}

export class AstraBridgeWsClient {
  private socket: Socket | null = null;
  private state: BridgeConnectionState = "disconnected";
  private currentTarget: DiscoveredBridgeState | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private manualDisconnect = false;
  private readonly callbacks: BridgeClientCallbacks;
  private getStateFileOverride: () => string;
  private getReconnectMs: () => number;
  private getHelloPayload: () => Record<string, unknown>;

  constructor(options: {
    callbacks: BridgeClientCallbacks;
    getStateFileOverride: () => string;
    getReconnectMs: () => number;
    getHelloPayload: () => Record<string, unknown>;
  }) {
    this.callbacks = options.callbacks;
    this.getStateFileOverride = options.getStateFileOverride;
    this.getReconnectMs = options.getReconnectMs;
    this.getHelloPayload = options.getHelloPayload;
  }

  get connectionState(): BridgeConnectionState {
    return this.state;
  }

  get connectedPort(): number | null {
    return this.state === "connected" && this.currentTarget ? this.currentTarget.port : null;
  }

  private setState(next: BridgeConnectionState, detail?: string): void {
    this.state = next;
    this.callbacks.onStateChange(next, detail);
  }

  async connect(): Promise<void> {
    if (this.disposed) return;
    this.manualDisconnect = false;
    this.clearReconnectTimer();
    this.closeSocketOnly();

    const discovered = await discoverBridgeState(this.getStateFileOverride());
    if (!discovered) {
      this.setState("disconnected", "Bridge discovery file not found");
      this.scheduleReconnect();
      return;
    }

    this.currentTarget = discovered;
    this.setState("connecting", `127.0.0.1:${discovered.port}`);

    const wsKey = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1").update(`${wsKey}${WS_GUID}`).digest("base64");

    const req = httpRequest({
      host: "127.0.0.1",
      port: discovered.port,
      path: "/ws",
      method: "GET",
      headers: {
        Host: `127.0.0.1:${discovered.port}`,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": wsKey,
        Authorization: `Bearer ${discovered.token}`,
      },
      timeout: 5000,
    });

    req.on("upgrade", (res, socket, head) => {
      const accept = String(res.headers["sec-websocket-accept"] ?? "").trim();
      if (accept !== expectedAccept) {
        this.callbacks.onLog("Rejected WebSocket upgrade: invalid Sec-WebSocket-Accept.");
        socket.destroy();
        this.setState("disconnected", "Invalid handshake");
        this.scheduleReconnect();
        return;
      }

      this.socket = socket;
      this.setState("connected", `127.0.0.1:${discovered.port}`);
      this.callbacks.onLog(`Connected to Astra IDE Bridge on 127.0.0.1:${discovered.port}.`);
      this.attachSocket(socket, head);
      this.sendJson({
        jsonrpc: "2.0",
        method: "ide/hello",
        params: this.getHelloPayload(),
      });
      this.startPing();
    });

    req.on("response", (res) => {
      const code = res.statusCode ?? 0;
      res.resume();
      this.callbacks.onLog(`Bridge refused connection (HTTP ${code}).`);
      this.setState("disconnected", `HTTP ${code}`);
      this.scheduleReconnect();
    });

    req.on("error", (err) => {
      this.callbacks.onLog(`Bridge connection failed: ${err.message}`);
      this.setState("disconnected", err.message);
      this.scheduleReconnect();
    });

    req.on("timeout", () => {
      req.destroy(new Error("Connection timed out"));
    });

    req.end();
  }

  disconnect(): void {
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    this.closeSocketOnly();
    this.setState("disconnected", "Disconnected by user");
  }

  dispose(): void {
    this.disposed = true;
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    this.closeSocketOnly();
  }

  sendJson(payload: Record<string, unknown>): boolean {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) return false;
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    this.socket.write(encodeMaskedWsFrame(raw, 0x1));
    return true;
  }

  private attachSocket(socket: Socket, head: Buffer): void {
    let rxBuf: Buffer = Buffer.alloc(0);
    let fragChunks: Buffer[] = [];
    let fragOpcode = 0;

    const handleData = (chunk: Buffer): void => {
      if (chunk.length === 0) return;
      rxBuf = Buffer.concat([rxBuf, chunk]);
      const parsed = decodeServerFrames(rxBuf);
      rxBuf = parsed.rest;
      if (parsed.tooBig) {
        socket.destroy();
        return;
      }

      for (const frame of parsed.frames) {
        if (frame.opcode === 0x8) {
          if (!socket.destroyed && socket.writable) {
            socket.write(encodeMaskedWsFrame(Buffer.from([0x03, 0xe8]), 0x8));
          }
          socket.end();
          return;
        }
        if (frame.opcode === 0x9) {
          if (!socket.destroyed && socket.writable) {
            socket.write(encodeMaskedWsFrame(frame.data, 0xa));
          }
          continue;
        }
        if (frame.opcode === 0xa) continue;

        if (frame.opcode === 0x1) {
          if (frame.fin) {
            void this.handleMessage(frame.data.toString("utf8"));
          } else {
            fragOpcode = 0x1;
            fragChunks = [frame.data];
          }
        } else if (frame.opcode === 0x0 && fragOpcode === 0x1) {
          fragChunks.push(frame.data);
          const totalSize = fragChunks.reduce((acc, b) => acc + b.length, 0);
          if (totalSize > MAX_FRAME_BYTES) {
            if (!socket.destroyed && socket.writable) {
              socket.write(encodeMaskedWsFrame(Buffer.from([0x03, 0xf1]), 0x8));
            }
            socket.destroy();
            return;
          }
          if (frame.fin) {
            const full = Buffer.concat(fragChunks).toString("utf8");
            fragChunks = [];
            fragOpcode = 0;
            void this.handleMessage(full);
          }
        }
      }
    };

    socket.on("data", handleData);
    socket.on("close", () => {
      if (this.socket === socket) {
        this.socket = null;
        this.stopPing();
        if (!this.disposed) {
          this.setState("disconnected", "Connection closed");
          if (!this.manualDisconnect) this.scheduleReconnect();
        }
      }
    });
    socket.on("error", (err) => {
      this.callbacks.onLog(`Bridge socket error: ${err.message}`);
    });

    if (head.length > 0) {
      handleData(head);
    }
  }

  private async handleMessage(raw: string): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const method = typeof msg["method"] === "string" ? msg["method"] : "";
    const id = typeof msg["id"] === "string" ? msg["id"] : null;
    const params =
      msg["params"] && typeof msg["params"] === "object" && !Array.isArray(msg["params"])
        ? (msg["params"] as Record<string, unknown>)
        : {};

    if (method === "bridge/welcome") {
      const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
      this.callbacks.onWelcome(sessionId);
      return;
    }
    if (method === "bridge/pong" || !method) return;

    if (id !== null) {
      try {
        const result = await this.callbacks.onRpcRequest(method, params, id);
        this.sendJson({ jsonrpc: "2.0", id, result });
      } catch (err) {
        this.sendJson({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return;
    }

    this.callbacks.onNotification?.(method, params);
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (!this.socket || this.socket.destroyed || !this.socket.writable) return;
      this.socket.write(encodeMaskedWsFrame(Buffer.from("ping", "utf8"), 0x9));
    }, 20_000);
    this.pingTimer.unref();
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private closeSocketOnly(): void {
    this.stopPing();
    const sock = this.socket;
    this.socket = null;
    if (sock && !sock.destroyed) {
      try {
        sock.write(encodeMaskedWsFrame(Buffer.from([0x03, 0xe8]), 0x8));
      } catch {
        // ignore
      }
      sock.destroy();
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.manualDisconnect || this.reconnectTimer) return;
    const delay = Math.max(500, Math.min(60_000, this.getReconnectMs()));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref();
  }
}
