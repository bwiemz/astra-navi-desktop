import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import type { Socket as NetSocket } from "node:net";
import { withoutSecrets } from "../secrets.ts";
import { validateLoopbackWsUrl } from "../../shared/vmcBridgeIpc.ts";
import type { VtsLoopbackClientOptions, VtsParameterValue } from "./types.ts";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const VTS_API_NAME = "VTubeStudioPublicAPI" as const;
const VTS_API_VERSION = "1.0" as const;
export const VTS_DEFAULT_CONNECT_TIMEOUT_MS = 3_000;
export const VTS_DEFAULT_RPC_TIMEOUT_MS = 3_000;
const VTS_MAX_INCOMING_FRAME_BYTES = 256 * 1024;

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
