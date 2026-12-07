import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type Socket } from "node:net";
import {
  classifyPluginNetLocality,
  isDeclaredPluginDestination,
  judgeResolvedPluginDestination,
  normalizeNetHost,
  PLUGIN_NET_WEB_PORTS,
  type PluginNetBrokerEvent,
  type PluginNetDestination,
} from "./pluginNetBroker.ts";
import { withoutSecrets } from "./secrets.ts";
import { ASTRA_WASM_PROTOCOL_VERSION } from "../shared/wasmPluginSandbox.ts";

/**
 * Host-mediated, DNS-pinned RFC 6455 WebSocket broker for WebAssembly plugins (`T-3b`).
 *
 * Security invariants:
 * - Raw WASI sockets remain unconditionally disabled (`-S tcp=n -S udp=n -S inherit-network=n`).
 * - Strictly gated on manifest network scope (`connect_mcp` / `read_web`) AND
 *   `judgeResolvedPluginDestination` (allowlist, DNS-pinned IP validation, private-IP,
 *   IPv4-mapped IPv6, link-local/cloud metadata SSRF block, reserved Astra loopback port
 *   block, and offline `holdRemote` block).
 * - Max concurrent open sockets = 1 per invocation.
 * - Strict frame byte cap, session byte cap, session timeout, and `withoutSecrets()` scrubbing
 *   on every returned frame and error string.
 */

export const WASM_WS_MAX_CONCURRENT_SOCKETS = 1;
export const WASM_WS_MAX_SESSIONS_PER_RUN = 8;
export const WASM_WS_MAX_SEND_BYTES = 64 * 1024;
export const WASM_WS_MAX_RECV_BYTES = 256 * 1024;
export const WASM_WS_MAX_SESSION_BYTES = 1024 * 1024;
export const WASM_WS_DEFAULT_TIMEOUT_MS = 5_000;
export const WASM_WS_MAX_TIMEOUT_MS = 8_000;
export const WASM_WS_MAX_EXCHANGE_MESSAGES = 16;

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const HTTP_HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const WS_PROTOCOL_TOKEN_RE = /^[A-Za-z0-9._-]{1,64}$/;
// eslint-disable-next-line no-control-regex
const HEADER_VALUE_FORBIDDEN_RE = /[\x00-\x08\x0a-\x1f\x7f\r\n]/;

export interface WasmHostWsPolicy {
  declaresNetwork: boolean;
  destinations: readonly PluginNetDestination[];
  allowPublicWeb: boolean;
  holdRemote?: {
    reason: string;
    destinations: readonly PluginNetDestination[];
    publicWeb: boolean;
  } | null;
  reservedLoopbackPorts: readonly number[];
  resolveHost?: (host: string) => Promise<string[]>;
  maxConcurrent?: number;
  maxSessions?: number;
  maxSendBytes?: number;
  maxRecvBytes?: number;
  maxSessionBytes?: number;
  maxTimeoutMs?: number;
  events: PluginNetBrokerEvent[];
}

export interface HostWsOpenFrameRequest {
  protocol?: string;
  kind: "host_ws_open";
  id: string;
  url: string;
  headers?: Record<string, string>;
  protocols?: string[];
  timeoutMs?: number;
}

export interface HostWsSendFrameRequest {
  protocol?: string;
  kind: "host_ws_send";
  id: string;
  sessionId: string;
  message: string;
}

export interface HostWsRecvFrameRequest {
  protocol?: string;
  kind: "host_ws_recv";
  id: string;
  sessionId: string;
  timeoutMs?: number;
}

export interface HostWsCloseFrameRequest {
  protocol?: string;
  kind: "host_ws_close";
  id: string;
  sessionId: string;
}

export interface HostWsExchangeFrameRequest {
  protocol?: string;
  kind: "host_ws_exchange";
  id: string;
  url: string;
  headers?: Record<string, string>;
  protocols?: string[];
  sendMessages?: string[];
  expectReplies?: number;
  timeoutMs?: number;
}

export type HostWsFrameRequest =
  | HostWsOpenFrameRequest
  | HostWsSendFrameRequest
  | HostWsRecvFrameRequest
  | HostWsCloseFrameRequest
  | HostWsExchangeFrameRequest;

export interface HostWsFrameResponse {
  protocol: typeof ASTRA_WASM_PROTOCOL_VERSION;
  kind: "host_ws_result";
  id: string;
  ok: boolean;
  blocked?: boolean;
  sessionId?: string;
  protocolSelected?: string | null;
  bytesSent?: number;
  message?: string | null;
  messages?: string[];
  closed?: boolean;
  closedCleanly?: boolean;
  error?: string;
}

async function defaultResolveHost(host: string): Promise<string[]> {
  if (isIP(host) !== 0) return [host];
  const entries = await lookup(host, { all: true, verbatim: true });
  return entries.map((e) => e.address);
}

/** Encodes a masked RFC 6455 client-to-server WebSocket frame. */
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

type FrameParseResult =
  | { ok: true; frames: ParsedWsFrame[]; rest: Buffer }
  | { ok: false; error: string };

/** Parses RFC 6455 server-to-client frames with strict masking and byte-cap checks. */
function parseServerFrames(buf: Buffer, maxFrameBytes: number): FrameParseResult {
  const frames: ParsedWsFrame[] = [];
  let offset = 0;
  while (buf.byteLength - offset >= 2) {
    const b0 = buf[offset] ?? 0;
    const b1 = buf[offset + 1] ?? 0;
    const fin = (b0 & 0x80) !== 0;
    const rsv = b0 & 0x70;
    if (rsv !== 0) {
      return { ok: false, error: "WebSocket server sent unsupported RSV bits." };
    }
    const opcode = b0 & 0x0f;
    const isControl = (opcode & 0x08) !== 0;
    if (isControl && !fin) {
      return {
        ok: false,
        error: "WebSocket protocol error: control frame must not be fragmented.",
      };
    }
    const masked = (b1 & 0x80) !== 0;
    if (masked) {
      return { ok: false, error: "WebSocket protocol error: server frame must not be masked." };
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
        return {
          ok: false,
          error: `WebSocket incoming frame exceeds ${maxFrameBytes} byte limit.`,
        };
      }
      len = Number(bigLen);
      headerLen = 10;
    }
    if (isControl && len > 125) {
      return {
        ok: false,
        error: "WebSocket protocol error: control frame payload must not exceed 125 bytes.",
      };
    }
    if (len > maxFrameBytes) {
      return {
        ok: false,
        error: `WebSocket incoming frame (${len} bytes) exceeds ${maxFrameBytes} byte limit.`,
      };
    }
    if (buf.byteLength - offset < headerLen + len) break;
    const payload = Buffer.from(buf.subarray(offset + headerLen, offset + headerLen + len));
    frames.push({ fin, opcode, payload });
    offset += headerLen + len;
  }
  return { ok: true, frames, rest: buf.subarray(offset) };
}

class MediatedWsSession {
  readonly id: string;
  readonly protocolSelected: string | null;
  private readonly socket: Socket;
  private readonly maxSendBytes: number;
  private readonly maxRecvBytes: number;
  private readonly maxSessionBytes: number;
  private readonly onClosed: () => void;
  private readonly sessionTimer: NodeJS.Timeout;
  private totalBytes = 0;
  private closed = false;
  private closedCleanly = false;
  private closeError: string | null = null;
  private pendingBuf: Buffer = Buffer.alloc(0);
  private fragOpcode: number | null = null;
  private fragChunks: Buffer[] = [];
  private fragBytes = 0;
  private readonly inbox: string[] = [];
  private waiters: Array<{
    resolve: (res: { ok: true; message: string | null; closed: boolean } | { ok: false; error: string }) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(options: {
    id: string;
    socket: Socket;
    head: Buffer;
    protocolSelected: string | null;
    maxSendBytes: number;
    maxRecvBytes: number;
    maxSessionBytes: number;
    sessionTimeoutMs: number;
    onClosed: () => void;
  }) {
    this.id = options.id;
    this.socket = options.socket;
    this.protocolSelected = options.protocolSelected;
    this.maxSendBytes = options.maxSendBytes;
    this.maxRecvBytes = options.maxRecvBytes;
    this.maxSessionBytes = options.maxSessionBytes;
    this.onClosed = options.onClosed;

    this.sessionTimer = setTimeout(() => {
      this.failAndClose(`WebSocket session timed out after ${options.sessionTimeoutMs}ms.`);
    }, options.sessionTimeoutMs);
    this.sessionTimer.unref();

    this.socket.on("data", (chunk: Buffer) => this.ingest(chunk));
    this.socket.on("error", (err) => this.failAndClose(err.message));
    this.socket.on("close", () => this.handleClose(this.closedCleanly));

    if (options.head.byteLength > 0) {
      this.ingest(options.head);
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private ingest(chunk: Buffer): void {
    if (this.closed) return;
    this.totalBytes += chunk.byteLength;
    if (this.totalBytes > this.maxSessionBytes) {
      this.failAndClose(`WebSocket session exceeded ${this.maxSessionBytes} byte transfer cap.`);
      return;
    }
    this.pendingBuf =
      this.pendingBuf.byteLength > 0 ? Buffer.concat([this.pendingBuf, chunk]) : chunk;
    const parsed = parseServerFrames(this.pendingBuf, this.maxRecvBytes);
    if (!parsed.ok) {
      this.failAndClose(parsed.error);
      return;
    }
    this.pendingBuf = parsed.rest;

    for (const frame of parsed.frames) {
      if (frame.opcode === 0x8) {
        // Close frame
        this.closedCleanly = true;
        if (!this.socket.destroyed) {
          try {
            this.socket.write(encodeMaskedClientFrame(0x8, Buffer.from([0x03, 0xe8])));
          } catch {
            // ignore write on closing socket
          }
          this.socket.end();
        }
        this.handleClose(true);
        return;
      }
      if (frame.opcode === 0x9) {
        // Ping -> Pong
        if (!this.socket.destroyed) {
          try {
            this.socket.write(encodeMaskedClientFrame(0x0a, frame.payload));
          } catch {
            // ignore
          }
        }
        continue;
      }
      if (frame.opcode === 0x0a) {
        // Pong -> ignore
        continue;
      }
      if (frame.opcode === 0x1 || frame.opcode === 0x2) {
        if (this.fragOpcode !== null) {
          this.failAndClose(
            "WebSocket protocol error: unexpected data frame during fragmented message.",
          );
          return;
        }
        if (frame.fin) {
          this.pushMessage(frame.opcode, frame.payload);
        } else {
          this.fragOpcode = frame.opcode;
          this.fragChunks = [frame.payload];
          this.fragBytes = frame.payload.byteLength;
        }
        continue;
      }
      if (frame.opcode === 0x0) {
        if (this.fragOpcode === null) {
          this.failAndClose("Unexpected WebSocket continuation frame.");
          return;
        }
        this.fragBytes += frame.payload.byteLength;
        if (this.fragBytes > this.maxRecvBytes) {
          this.failAndClose(
            `WebSocket fragmented message exceeded ${this.maxRecvBytes} byte limit.`,
          );
          return;
        }
        this.fragChunks.push(frame.payload);
        if (frame.fin) {
          const full = Buffer.concat(this.fragChunks);
          const op = this.fragOpcode;
          this.fragOpcode = null;
          this.fragChunks = [];
          this.fragBytes = 0;
          this.pushMessage(op, full);
        }
        continue;
      }
      this.failAndClose(`Unsupported WebSocket opcode 0x${frame.opcode.toString(16)}.`);
      return;
    }
  }

  private pushMessage(opcode: number, payload: Buffer): void {
    let scrubbed: string;
    if (opcode === 0x2) {
      const asUtf8 = payload.toString("utf8");
      const cleanedUtf8 = withoutSecrets(asUtf8);
      scrubbed =
        cleanedUtf8 !== asUtf8
          ? Buffer.from(cleanedUtf8, "utf8").toString("base64")
          : payload.toString("base64");
    } else {
      scrubbed = withoutSecrets(payload.toString("utf8"));
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: true, message: scrubbed, closed: false });
      return;
    }
    if (this.inbox.length >= 64) {
      this.failAndClose("WebSocket receive queue limit exceeded.");
      return;
    }
    this.inbox.push(scrubbed);
  }

  sendText(message: string): { ok: true; bytesSent: number } | { ok: false; error: string } {
    if (this.closed || this.socket.destroyed) {
      return { ok: false, error: this.closeError ?? "WebSocket session is closed." };
    }
    const payload = Buffer.from(message, "utf8");
    if (payload.byteLength > this.maxSendBytes) {
      return {
        ok: false,
        error: `WebSocket outgoing message (${payload.byteLength} bytes) exceeds ${this.maxSendBytes} byte limit.`,
      };
    }
    this.totalBytes += payload.byteLength;
    if (this.totalBytes > this.maxSessionBytes) {
      this.failAndClose(`WebSocket session exceeded ${this.maxSessionBytes} byte transfer cap.`);
      return {
        ok: false,
        error: `WebSocket session exceeded ${this.maxSessionBytes} byte transfer cap.`,
      };
    }
    try {
      this.socket.write(encodeMaskedClientFrame(0x1, payload));
      return { ok: true, bytesSent: payload.byteLength };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.failAndClose(msg);
      return { ok: false, error: withoutSecrets(msg) };
    }
  }

  recv(timeoutMs: number): Promise<
    { ok: true; message: string | null; closed: boolean } | { ok: false; error: string }
  > {
    const queued = this.inbox.shift();
    if (queued !== undefined) {
      return Promise.resolve({ ok: true, message: queued, closed: false });
    }
    if (this.closed) {
      if (this.closeError) return Promise.resolve({ ok: false, error: this.closeError });
      return Promise.resolve({ ok: true, message: null, closed: true });
    }
    return new Promise((resolveRecv) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.timer !== timer);
        resolveRecv({ ok: false, error: `WebSocket receive timed out after ${timeoutMs}ms.` });
      }, timeoutMs);
      timer.unref();
      this.waiters.push({ resolve: resolveRecv, timer });
    });
  }

  close(force = false): boolean {
    if (this.closed) {
      if (force && !this.socket.destroyed) this.socket.destroy();
      return this.closedCleanly;
    }
    this.closedCleanly = true;
    if (!this.socket.destroyed) {
      try {
        this.socket.write(encodeMaskedClientFrame(0x8, Buffer.from([0x03, 0xe8])));
      } catch {
        // ignore
      }
      if (force) {
        this.socket.destroy();
      } else {
        this.socket.end();
        const sock = this.socket;
        const destroyTimer = setTimeout(() => {
          if (!sock.destroyed) sock.destroy();
        }, 100);
        destroyTimer.unref();
      }
    }
    this.handleClose(true);
    return true;
  }

  private failAndClose(reason: string): void {
    const clean = withoutSecrets(reason);
    if (!this.closeError) this.closeError = clean;
    if (!this.socket.destroyed) this.socket.destroy();
    this.handleClose(false);
  }

  private handleClose(clean: boolean): void {
    if (this.closed) return;
    this.closed = true;
    this.closedCleanly = clean && this.closeError === null;
    clearTimeout(this.sessionTimer);
    const pendingWaiters = this.waiters;
    this.waiters = [];
    for (const waiter of pendingWaiters) {
      clearTimeout(waiter.timer);
      if (this.closeError) {
        waiter.resolve({ ok: false, error: this.closeError });
      } else {
        waiter.resolve({ ok: true, message: null, closed: true });
      }
    }
    this.onClosed();
  }
}

export class WasmPluginWsManager {
  private readonly policy: WasmHostWsPolicy;
  private readonly signal?: AbortSignal;
  private readonly maxConcurrent: number;
  private readonly maxSessions: number;
  private readonly maxSendBytes: number;
  private readonly maxRecvBytes: number;
  private readonly maxSessionBytes: number;
  private readonly maxTimeoutMs: number;
  private readonly sessions = new Map<string, MediatedWsSession>();
  private readonly inFlightRequests = new Set<ClientRequest>();
  private openingCount = 0;
  private totalSessions = 0;
  private nextId = 1;

  constructor(policy: WasmHostWsPolicy, signal?: AbortSignal) {
    this.policy = policy;
    this.signal = signal;
    this.maxConcurrent = Math.max(
      1,
      Math.trunc(policy.maxConcurrent ?? WASM_WS_MAX_CONCURRENT_SOCKETS),
    );
    this.maxSessions = Math.max(1, Math.trunc(policy.maxSessions ?? WASM_WS_MAX_SESSIONS_PER_RUN));
    this.maxSendBytes = Math.max(
      256,
      Math.min(WASM_WS_MAX_SEND_BYTES, Math.trunc(policy.maxSendBytes ?? WASM_WS_MAX_SEND_BYTES)),
    );
    this.maxRecvBytes = Math.max(
      256,
      Math.min(WASM_WS_MAX_RECV_BYTES, Math.trunc(policy.maxRecvBytes ?? WASM_WS_MAX_RECV_BYTES)),
    );
    this.maxSessionBytes = Math.max(
      1024,
      Math.min(
        WASM_WS_MAX_SESSION_BYTES,
        Math.trunc(policy.maxSessionBytes ?? WASM_WS_MAX_SESSION_BYTES),
      ),
    );
    this.maxTimeoutMs = Math.max(
      250,
      Math.min(WASM_WS_MAX_TIMEOUT_MS, Math.trunc(policy.maxTimeoutMs ?? WASM_WS_MAX_TIMEOUT_MS)),
    );
  }

  get activeSocketCount(): number {
    return this.sessions.size + this.openingCount;
  }

  closeAll(): void {
    for (const req of [...this.inFlightRequests]) {
      try {
        req.destroy(new Error("WebSocket manager closed."));
      } catch {
        // ignore
      }
    }
    this.inFlightRequests.clear();
    for (const session of [...this.sessions.values()]) {
      session.close(true);
    }
    this.sessions.clear();
  }

  private async evaluateDestination(
    rawUrl: string,
    timeoutMs: number,
  ): Promise<
    | { ok: true; url: URL; host: string; port: number; pinnedIp: string; pinnedFamily: 4 | 6 }
    | { ok: false; error: string; blocked: boolean }
  > {
    if (!this.policy.declaresNetwork) {
      this.policy.events.push({
        host: "denied",
        port: 0,
        allowed: false,
        reason: "Plugin did not declare network access.",
      });
      return {
        ok: false,
        blocked: true,
        error: "Plugin WebSocket access denied: this plugin did not declare network access.",
      };
    }

    if (typeof rawUrl !== "string" || /[\r\n\0]/.test(rawUrl)) {
      return {
        ok: false,
        blocked: true,
        error: "WebSocket URL contains illegal CR/LF/NUL control characters.",
      };
    }

    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return { ok: false, blocked: true, error: "Invalid WebSocket URL." };
    }
    if (url.protocol !== "ws:" && url.protocol !== "wss:") {
      return {
        ok: false,
        blocked: true,
        error: `Unsupported WebSocket URL scheme "${url.protocol}" (expected ws: or wss:).`,
      };
    }
    if (url.username || url.password) {
      return {
        ok: false,
        blocked: true,
        error: "Embedded URL credentials are not allowed in WebSocket URLs.",
      };
    }

    const host = normalizeNetHost(url.hostname);
    const port = url.port ? Number(url.port) : url.protocol === "wss:" ? 443 : 80;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, blocked: true, error: "Invalid WebSocket destination host or port." };
    }

    const matchedDeclared = this.policy.destinations.find(
      (d) =>
        d.port === port &&
        (d.host === host ||
          (d.host === "localhost" && host === "127.0.0.1") ||
          (d.host === "127.0.0.1" && host === "localhost")),
    );
    const allowViaWeb =
      !matchedDeclared && this.policy.allowPublicWeb && PLUGIN_NET_WEB_PORTS.includes(port);

    if (!matchedDeclared && !allowViaWeb) {
      const held = this.policy.holdRemote;
      if (
        held &&
        (isDeclaredPluginDestination(held.destinations, host, port) ||
          (held.publicWeb && PLUGIN_NET_WEB_PORTS.includes(port)))
      ) {
        this.policy.events.push({ host, port, allowed: false, reason: held.reason });
        return {
          ok: false,
          blocked: true,
          error: `Plugin WebSocket access denied: ${host}:${port} waits. ${held.reason}`,
        };
      }
      const reason = `${host}:${port} is not a destination this plugin declared.`;
      this.policy.events.push({ host, port, allowed: false, reason });
      return {
        ok: false,
        blocked: true,
        error: `Plugin WebSocket access denied: ${reason}`,
      };
    }

    const resolver = this.policy.resolveHost ?? defaultResolveHost;
    let addresses: string[];
    let dnsTimer: NodeJS.Timeout | undefined;
    try {
      addresses = await Promise.race([
        resolver(host),
        new Promise<never>((_resolve, reject) => {
          dnsTimer = setTimeout(() => reject(new Error("DNS lookup timed out")), timeoutMs);
          dnsTimer.unref();
        }),
      ]);
    } catch {
      const reason = `Could not resolve ${host}.`;
      this.policy.events.push({ host, port, allowed: false, reason });
      return { ok: false, blocked: true, error: reason };
    } finally {
      if (dnsTimer) clearTimeout(dnsTimer);
    }

    const decision = judgeResolvedPluginDestination({
      host,
      port,
      addresses,
      origin: matchedDeclared?.origin ?? "plugin",
      web: allowViaWeb,
      locality: matchedDeclared?.locality ?? classifyPluginNetLocality(host),
      reservedLoopbackPorts: this.policy.reservedLoopbackPorts,
    });
    if (!decision.ok) {
      this.policy.events.push({ host, port, allowed: false, reason: decision.reason });
      return {
        ok: false,
        blocked: true,
        error: `Plugin WebSocket access denied: ${decision.reason}`,
      };
    }

    this.policy.events.push({ host, port, allowed: true });
    const pinnedIp = decision.address;
    const pinnedFamily: 4 | 6 = isIP(pinnedIp) === 6 ? 6 : 4;
    return { ok: true, url, host, port, pinnedIp, pinnedFamily };
  }

  private async connectSession(options: {
    url: string;
    headers?: Record<string, string>;
    protocols?: string[];
    timeoutMs?: number;
  }): Promise<{ ok: true; session: MediatedWsSession } | { ok: false; error: string; blocked: boolean }> {
    if (this.activeSocketCount >= this.maxConcurrent) {
      return {
        ok: false,
        blocked: true,
        error: `Plugin WebSocket concurrent socket limit reached (max ${this.maxConcurrent} open socket).`,
      };
    }
    if (this.totalSessions >= this.maxSessions) {
      return {
        ok: false,
        blocked: true,
        error: `Plugin WebSocket session limit reached (max ${this.maxSessions} sessions per run).`,
      };
    }

    const timeoutMs = Math.max(
      250,
      Math.min(
        this.maxTimeoutMs,
        Math.trunc(Number(options.timeoutMs ?? WASM_WS_DEFAULT_TIMEOUT_MS)) ||
          WASM_WS_DEFAULT_TIMEOUT_MS,
      ),
    );

    this.openingCount += 1;
    let slotReleased = false;
    const releaseOpening = (): void => {
      if (!slotReleased) {
        slotReleased = true;
        this.openingCount = Math.max(0, this.openingCount - 1);
      }
    };

    try {
      const checked = await this.evaluateDestination(options.url, timeoutMs);
      if (!checked.ok) {
        releaseOpening();
        return checked;
      }

      this.totalSessions += 1;
      const wsKey = randomBytes(16).toString("base64");
      const expectedAccept = createHash("sha1")
        .update(`${wsKey}${WS_MAGIC_GUID}`, "utf8")
        .digest("base64");

      const safeHeaders: Record<string, string> = {};
      if (options.headers && typeof options.headers === "object") {
        for (const [k, v] of Object.entries(options.headers)) {
          if (typeof v !== "string") {
            releaseOpening();
            return {
              ok: false,
              blocked: true,
              error: `Invalid WebSocket header value for "${withoutSecrets(k.slice(0, 64))}".`,
            };
          }
          if (!HTTP_HEADER_TOKEN_RE.test(k) || HEADER_VALUE_FORBIDDEN_RE.test(v)) {
            releaseOpening();
            return {
              ok: false,
              blocked: true,
              error: "Refused unsafe WebSocket header name or CRLF/control characters in header.",
            };
          }
          const lower = k.toLowerCase();
          if (
            lower === "host" ||
            lower === "connection" ||
            lower === "upgrade" ||
            lower.startsWith("sec-websocket-")
          ) {
            continue;
          }
          safeHeaders[k] = v;
        }
      }
      safeHeaders["Connection"] = "Upgrade";
      safeHeaders["Upgrade"] = "websocket";
      safeHeaders["Sec-WebSocket-Version"] = "13";
      safeHeaders["Sec-WebSocket-Key"] = wsKey;

      if (options.protocols !== undefined) {
        if (!Array.isArray(options.protocols)) {
          releaseOpening();
          return {
            ok: false,
            blocked: true,
            error: "WebSocket protocols must be an array of valid subprotocol tokens.",
          };
        }
        const cleanProtos: string[] = [];
        for (const p of options.protocols.slice(0, 8)) {
          if (typeof p !== "string" || !WS_PROTOCOL_TOKEN_RE.test(p)) {
            releaseOpening();
            return {
              ok: false,
              blocked: true,
              error: "Refused unsafe WebSocket subprotocol token (CRLF/invalid characters).",
            };
          }
          cleanProtos.push(p);
        }
        if (cleanProtos.length > 0) {
          safeHeaders["Sec-WebSocket-Protocol"] = cleanProtos.join(", ");
        }
      }

      const httpProtocol = checked.url.protocol === "wss:" ? "https:" : "http:";
      const reqFn = httpProtocol === "https:" ? httpsRequest : httpRequest;

      return await new Promise((resolveConnect) => {
        let settled = false;
        let reqRef: ClientRequest | null = null;
        const finish = (
          res:
            | { ok: true; session: MediatedWsSession }
            | { ok: false; error: string; blocked: boolean },
        ): void => {
          if (settled) return;
          settled = true;
          if (reqRef) this.inFlightRequests.delete(reqRef);
          releaseOpening();
          resolveConnect(res);
        };

        let req: ClientRequest;
        try {
          req = reqFn({
            protocol: httpProtocol,
            hostname: checked.url.hostname,
            port: checked.port,
            path: `${checked.url.pathname}${checked.url.search}`,
            method: "GET",
            headers: safeHeaders,
            timeout: timeoutMs,
            // Pin DNS strictly to the validated IP from judgeResolvedPluginDestination.
            lookup: ((_h: string, opts: unknown, cb?: unknown) => {
              const callback = (typeof opts === "function" ? opts : cb) as (
                err: NodeJS.ErrnoException | null,
                address: string | Array<{ address: string; family: number }>,
                family?: number,
              ) => void;
              const allRequested =
                typeof opts === "object" &&
                opts !== null &&
                (opts as { all?: boolean }).all === true;
              if (allRequested) {
                callback(null, [{ address: checked.pinnedIp, family: checked.pinnedFamily }]);
              } else {
                callback(null, checked.pinnedIp, checked.pinnedFamily);
              }
            }) as never,
          });
        } catch (err) {
          finish({
            ok: false,
            blocked: true,
            error: withoutSecrets(err instanceof Error ? err.message : String(err)),
          });
          return;
        }
        reqRef = req;
        this.inFlightRequests.add(req);

        const onAbort = (): void => {
          req.destroy(new Error("WebSocket connection aborted."));
          finish({ ok: false, blocked: false, error: "WebSocket connection cancelled." });
        };
        if (this.signal) {
          if (this.signal.aborted) {
            onAbort();
            return;
          }
          this.signal.addEventListener("abort", onAbort, { once: true });
        }

        const cleanupAbort = (): void => {
          this.signal?.removeEventListener("abort", onAbort);
        };

        req.on("upgrade", (res: IncomingMessage, socket: Socket, head: Buffer) => {
          cleanupAbort();
          const acceptHeader = String(res.headers["sec-websocket-accept"] ?? "").trim();
          if (acceptHeader !== expectedAccept) {
            socket.destroy();
            finish({
              ok: false,
              blocked: true,
              error: "WebSocket handshake failed: invalid Sec-WebSocket-Accept header.",
            });
            return;
          }
          const sessionId = `ws-${this.nextId++}`;
          const protoHeader = res.headers["sec-websocket-protocol"];
          const protocolSelected =
            typeof protoHeader === "string" && protoHeader.trim().length > 0
              ? withoutSecrets(protoHeader.trim())
              : null;
          const session = new MediatedWsSession({
            id: sessionId,
            socket,
            head,
            protocolSelected,
            maxSendBytes: this.maxSendBytes,
            maxRecvBytes: this.maxRecvBytes,
            maxSessionBytes: this.maxSessionBytes,
            sessionTimeoutMs: timeoutMs,
            onClosed: () => {
              this.sessions.delete(sessionId);
            },
          });
          this.sessions.set(sessionId, session);
          finish({ ok: true, session });
        });

        req.on("response", (res: IncomingMessage) => {
          cleanupAbort();
          const status = res.statusCode ?? 0;
          res.destroy();
          const isRedirect = status >= 300 && status < 400;
          finish({
            ok: false,
            blocked: isRedirect,
            error: isRedirect
              ? `WebSocket redirect (HTTP ${status}) refused; redirects are never followed.`
              : `WebSocket upgrade rejected with HTTP status ${status}.`,
          });
        });

        req.on("timeout", () => {
          cleanupAbort();
          req.destroy(new Error("timeout"));
          finish({
            ok: false,
            blocked: false,
            error: `WebSocket handshake timed out after ${timeoutMs}ms.`,
          });
        });

        req.on("error", (err) => {
          cleanupAbort();
          finish({ ok: false, blocked: false, error: withoutSecrets(err.message) });
        });

        req.end();
      });
    } catch (err) {
      releaseOpening();
      return {
        ok: false,
        blocked: false,
        error: withoutSecrets(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async open(req: HostWsOpenFrameRequest): Promise<HostWsFrameResponse> {
    const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "ws";
    const connected = await this.connectSession({
      url: req.url,
      headers: req.headers,
      protocols: req.protocols,
      timeoutMs: req.timeoutMs,
    });
    if (!connected.ok) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_ws_result",
        id,
        ok: false,
        ...(connected.blocked ? { blocked: true } : {}),
        error: withoutSecrets(connected.error),
      };
    }
    return {
      protocol: ASTRA_WASM_PROTOCOL_VERSION,
      kind: "host_ws_result",
      id,
      ok: true,
      sessionId: connected.session.id,
      protocolSelected: connected.session.protocolSelected,
    };
  }

  send(req: HostWsSendFrameRequest): HostWsFrameResponse {
    const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "ws";
    const session = this.sessions.get(String(req.sessionId ?? ""));
    if (!session) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_ws_result",
        id,
        ok: false,
        error: "Unknown or closed WebSocket sessionId.",
      };
    }
    if (typeof req.message !== "string") {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_ws_result",
        id,
        ok: false,
        blocked: true,
        error: "WebSocket send message must be a UTF-8 string.",
      };
    }
    const res = session.sendText(req.message);
    if (!res.ok) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_ws_result",
        id,
        ok: false,
        blocked: /limit|cap/i.test(res.error),
        error: withoutSecrets(res.error),
      };
    }
    return {
      protocol: ASTRA_WASM_PROTOCOL_VERSION,
      kind: "host_ws_result",
      id,
      ok: true,
      sessionId: session.id,
      bytesSent: res.bytesSent,
    };
  }

  async recv(req: HostWsRecvFrameRequest): Promise<HostWsFrameResponse> {
    const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "ws";
    const session = this.sessions.get(String(req.sessionId ?? ""));
    if (!session) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_ws_result",
        id,
        ok: false,
        error: "Unknown or closed WebSocket sessionId.",
      };
    }
    const timeoutMs = Math.max(
      100,
      Math.min(
        this.maxTimeoutMs,
        Math.trunc(Number(req.timeoutMs ?? WASM_WS_DEFAULT_TIMEOUT_MS)) ||
          WASM_WS_DEFAULT_TIMEOUT_MS,
      ),
    );
    const res = await session.recv(timeoutMs);
    if (!res.ok) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_ws_result",
        id,
        ok: false,
        error: withoutSecrets(res.error),
      };
    }
    return {
      protocol: ASTRA_WASM_PROTOCOL_VERSION,
      kind: "host_ws_result",
      id,
      ok: true,
      sessionId: session.id,
      message: res.message,
      closed: res.closed,
    };
  }

  close(req: HostWsCloseFrameRequest): HostWsFrameResponse {
    const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "ws";
    const sessionId = String(req.sessionId ?? "");
    const session = this.sessions.get(sessionId);
    if (!session) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_ws_result",
        id,
        ok: true,
        sessionId,
        closed: true,
        closedCleanly: true,
      };
    }
    const clean = session.close();
    this.sessions.delete(sessionId);
    return {
      protocol: ASTRA_WASM_PROTOCOL_VERSION,
      kind: "host_ws_result",
      id,
      ok: true,
      sessionId,
      closed: true,
      closedCleanly: clean,
    };
  }

  async exchange(req: HostWsExchangeFrameRequest): Promise<HostWsFrameResponse> {
    const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "ws";
    const sendMessages = Array.isArray(req.sendMessages) ? req.sendMessages : [];
    if (sendMessages.length > WASM_WS_MAX_EXCHANGE_MESSAGES) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_ws_result",
        id,
        ok: false,
        blocked: true,
        error: `WebSocket exchange exceeds max ${WASM_WS_MAX_EXCHANGE_MESSAGES} outgoing messages.`,
      };
    }
    for (const msg of sendMessages) {
      if (typeof msg !== "string") {
        return {
          protocol: ASTRA_WASM_PROTOCOL_VERSION,
          kind: "host_ws_result",
          id,
          ok: false,
          blocked: true,
          error: "WebSocket exchange messages must be UTF-8 strings.",
        };
      }
      if (Buffer.byteLength(msg, "utf8") > this.maxSendBytes) {
        return {
          protocol: ASTRA_WASM_PROTOCOL_VERSION,
          kind: "host_ws_result",
          id,
          ok: false,
          blocked: true,
          error: `WebSocket outgoing message exceeds ${this.maxSendBytes} byte limit.`,
        };
      }
    }

    const expectReplies = Math.max(
      0,
      Math.min(
        WASM_WS_MAX_EXCHANGE_MESSAGES,
        Math.trunc(Number(req.expectReplies ?? Math.max(1, sendMessages.length))),
      ),
    );
    const timeoutMs = Math.max(
      250,
      Math.min(
        this.maxTimeoutMs,
        Math.trunc(Number(req.timeoutMs ?? WASM_WS_DEFAULT_TIMEOUT_MS)) ||
          WASM_WS_DEFAULT_TIMEOUT_MS,
      ),
    );

    const connected = await this.connectSession({
      url: req.url,
      headers: req.headers,
      protocols: req.protocols,
      timeoutMs,
    });
    if (!connected.ok) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_ws_result",
        id,
        ok: false,
        ...(connected.blocked ? { blocked: true } : {}),
        error: withoutSecrets(connected.error),
      };
    }

    const session = connected.session;
    try {
      for (const msg of sendMessages) {
        const sent = session.sendText(msg);
        if (!sent.ok) {
          return {
            protocol: ASTRA_WASM_PROTOCOL_VERSION,
            kind: "host_ws_result",
            id,
            ok: false,
            blocked: /limit|cap/i.test(sent.error),
            error: withoutSecrets(sent.error),
          };
        }
      }

      const received: string[] = [];
      const deadline = Date.now() + timeoutMs;
      while (received.length < expectReplies) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return {
            protocol: ASTRA_WASM_PROTOCOL_VERSION,
            kind: "host_ws_result",
            id,
            ok: false,
            error: `WebSocket exchange timed out waiting for reply ${received.length + 1}/${expectReplies}.`,
          };
        }
        const next = await session.recv(remaining);
        if (!next.ok) {
          return {
            protocol: ASTRA_WASM_PROTOCOL_VERSION,
            kind: "host_ws_result",
            id,
            ok: false,
            blocked: /limit|cap|masked/i.test(next.error),
            error: withoutSecrets(next.error),
          };
        }
        if (next.closed) break;
        if (next.message !== null) received.push(next.message);
      }

      const closedCleanly = session.close();
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_ws_result",
        id,
        ok: true,
        protocolSelected: session.protocolSelected,
        messages: received,
        closedCleanly,
      };
    } finally {
      session.close();
      this.sessions.delete(session.id);
    }
  }

  async dispatch(req: HostWsFrameRequest): Promise<HostWsFrameResponse> {
    switch (req.kind) {
      case "host_ws_open":
        return this.open(req);
      case "host_ws_send":
        return this.send(req);
      case "host_ws_recv":
        return this.recv(req);
      case "host_ws_close":
        return this.close(req);
      case "host_ws_exchange":
        return this.exchange(req);
    }
  }
}
