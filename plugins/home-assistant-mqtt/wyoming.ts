import {
  createConnection,
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from "node:net";
import type { LocalEventBus } from "../../src/core/eventBus.ts";
import {
  ListenerTokenRegistry,
  PerClientRateLimiter,
  extractBearerToken,
  isStrictLoopbackHost,
  normalizeClientIp,
  scrubSecretsRecursive,
  validateListenerBindHost,
  type ListenerTokenInput,
  type VerifiedListenerToken,
} from "../../src/core/listenerSecurity.ts";
import { withoutSecrets } from "../../src/core/secrets.ts";
import { isPrivateLanHost } from "../../src/core/workerMesh.ts";

/**
 * Wyoming Protocol JSON-over-TCP Server & Client Bridge for ESP32 / RPi Voice Satellites
 * (Rhasspy / Home Assistant Assist Pipeline wire protocol).
 *
 * Wire framing:
 *   `<UTF-8 JSON header line>\n`
 *   `<optional data_length bytes of UTF-8 JSON>`
 *   `<optional payload_length bytes of binary payload (e.g. 16-bit PCM audio)>`
 *
 * Security boundaries:
 * - Binds strictly to loopback by default (`lanOptIn: false`), or private LAN (`lanOptIn: true`).
 * - Rejects TCP sockets whose `remoteAddress` violates the active loopback/LAN policy.
 * - Requires explicit pre-auth `auth` handshake verified via `ListenerTokenRegistry` before
 *   accepting any operational frame or emitting onto `LocalEventBus`.
 * - Enforces frame/buffer/response size caps, auth/idle/request timeouts, connection limits,
 *   and bounded per-client rate limiting.
 */

export const WYOMING_PROTOCOL_VERSION = "1.5.2";

const MAX_HEADER_LINE_BYTES = 16 * 1024;
const MAX_DATA_BYTES = 64 * 1024;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_UTTERANCE_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_TYPE_LENGTH = 64;
const MAX_PARSER_BUFFER_BYTES = MAX_HEADER_LINE_BYTES + MAX_DATA_BYTES + MAX_PAYLOAD_BYTES;
const DEFAULT_MAX_CONNECTIONS = 16;
const DEFAULT_MAX_CONNECTIONS_PER_IP = 4;
const DEFAULT_AUTH_TIMEOUT_MS = 5_000;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_RATE_LIMIT_PER_MIN = 120;
const DEFAULT_MAX_FRAMES_PER_MIN = 600;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TTS_AUDIO_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TRANSCRIPT_BYTES = 32 * 1024;
const DEFAULT_MAX_BACKPRESSURE_BYTES = 1024 * 1024;
const DEFAULT_MAX_PENDING_FRAMES = 64;

export interface WyomingEvent {
  type: string;
  version?: string;
  data?: Record<string, unknown>;
  payload?: Buffer;
}

export interface WyomingAudioFormat {
  rate: number;
  width: number;
  channels: number;
}

export interface WyomingServiceInfo {
  name: string;
  description: string;
  version: string;
  languages: readonly string[];
  voices?: readonly { name: string; languages: readonly string[]; description?: string }[];
  wakeWords?: readonly string[];
}

export interface WyomingBridgeOptions {
  /** Bind host — must be loopback or (when `lanOptIn: true`) a private LAN IP (default `127.0.0.1`). */
  host?: string;
  /** Explicit LAN bind opt-in; defaults to false (loopback only). */
  lanOptIn?: boolean;
  /** TCP listen port (default `10700`; pass `0` for ephemeral test port). */
  port?: number;
  /** Required authentication token / pre-shared key for satellite connections. */
  authToken?: string;
  /** Alias for `authToken` (pre-shared key). */
  psk?: string;
  /** Optional list of scoped/labeled authentication tokens. */
  tokens?: readonly (string | ListenerTokenInput)[];
  maxConnections?: number;
  maxConnectionsPerIp?: number;
  authTimeoutMs?: number;
  idleTimeoutMs?: number;
  requestTimeoutMs?: number;
  rateLimitPerMinute?: number;
  maxFramesPerMinute?: number;
  rateLimitNow?: () => number;
  maxResponseBytes?: number;
  maxTtsAudioBytes?: number;
  maxTranscriptBytes?: number;
  maxSocketBackpressureBytes?: number;
  bus?: LocalEventBus;
  info?: Partial<WyomingServiceInfo>;
  /** Handles satellite ASR utterance audio (`pcm16le` buffer + audio format) -> transcript text. */
  onTranscribe?: (
    audioPcm: Buffer,
    format: WyomingAudioFormat,
    meta: { language?: string; remoteAddress: string },
  ) => Promise<{ text: string; language?: string }>;
  /** Handles satellite TTS request -> PCM16 audio + format. */
  onSynthesize?: (
    text: string,
    options: { voice?: string; language?: string; remoteAddress: string },
  ) => Promise<{ audioPcm: Buffer; format: WyomingAudioFormat }>;
  /** Optional wake/satellite event hook. */
  onSatelliteEvent?: (event: WyomingEvent, remoteAddress: string) => void;
}

function withDeadline<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(message));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Encodes a Wyoming protocol event into JSON-line + optional data + binary payload bytes. */
export function encodeWyomingEvent(event: WyomingEvent): Buffer {
  const payload = event.payload && event.payload.length > 0 ? event.payload : null;
  const dataObj = event.data && Object.keys(event.data).length > 0 ? event.data : undefined;
  const headerObj: Record<string, unknown> = {
    type: event.type,
    version: event.version ?? WYOMING_PROTOCOL_VERSION,
  };
  if (dataObj) headerObj["data"] = dataObj;
  if (payload) headerObj["payload_length"] = payload.length;

  const headerBuf = Buffer.from(`${JSON.stringify(headerObj)}\n`, "utf8");
  return payload ? Buffer.concat([headerBuf, payload]) : headerBuf;
}

interface PendingWyomingFrame {
  type: string;
  version?: string;
  inlineData: Record<string, unknown>;
  dataLength: number;
  payloadLength: number;
}

/**
 * Incremental streaming parser for Wyoming JSON-over-TCP frames.
 * Handles arbitrary TCP segment boundaries and enforces strict frame-size limits.
 */
export class WyomingFrameParser {
  private buffer: Buffer = Buffer.alloc(0);
  private pending: PendingWyomingFrame | null = null;

  push(chunk: Buffer): WyomingEvent[] {
    if (chunk.length === 0) return [];
    if (this.buffer.length + chunk.length > MAX_PARSER_BUFFER_BYTES) {
      this.reset();
      throw new Error("Wyoming parser buffer exceeded maximum allowed size.");
    }
    this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    const events: WyomingEvent[] = [];

    for (;;) {
      if (!this.pending) {
        const nl = this.buffer.indexOf(0x0a);
        if (nl === -1) {
          if (this.buffer.length > MAX_HEADER_LINE_BYTES) {
            throw new Error("Wyoming header line exceeded maximum allowed size.");
          }
          break;
        }
        if (nl > MAX_HEADER_LINE_BYTES) {
          throw new Error("Wyoming header line exceeded maximum allowed size.");
        }
        const line = this.buffer.subarray(0, nl).toString("utf8").trim();
        this.buffer = this.buffer.subarray(nl + 1);
        if (!line) continue;

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          throw new Error("Malformed Wyoming JSON header line.");
        }
        if (typeof parsed["type"] !== "string" || parsed["type"].trim().length === 0) {
          throw new Error("Wyoming event header missing required string \"type\".");
        }
        const frameType = parsed["type"].trim();
        if (frameType.length > MAX_TYPE_LENGTH) {
          throw new Error("Wyoming event type exceeded maximum allowed length.");
        }
        const dataLength =
          typeof parsed["data_length"] === "number" && Number.isInteger(parsed["data_length"])
            ? parsed["data_length"]
            : 0;
        const payloadLength =
          typeof parsed["payload_length"] === "number" && Number.isInteger(parsed["payload_length"])
            ? parsed["payload_length"]
            : 0;
        if (dataLength < 0 || dataLength > MAX_DATA_BYTES) {
          throw new Error(`Wyoming data_length ${dataLength} out of bounds.`);
        }
        if (payloadLength < 0 || payloadLength > MAX_PAYLOAD_BYTES) {
          throw new Error(`Wyoming payload_length ${payloadLength} out of bounds.`);
        }

        const inlineData =
          typeof parsed["data"] === "object" &&
          parsed["data"] !== null &&
          !Array.isArray(parsed["data"])
            ? { ...(parsed["data"] as Record<string, unknown>) }
            : {};
        if (Buffer.byteLength(JSON.stringify(inlineData), "utf8") + dataLength > MAX_DATA_BYTES) {
          throw new Error("Wyoming combined data payload exceeded maximum allowed size.");
        }
        this.pending = {
          type: frameType,
          ...(typeof parsed["version"] === "string" ? { version: parsed["version"] } : {}),
          inlineData,
          dataLength,
          payloadLength,
        };
      }

      const needed = this.pending.dataLength + this.pending.payloadLength;
      if (this.buffer.length < needed) break;

      let mergedData = this.pending.inlineData;
      let cursor = 0;
      if (this.pending.dataLength > 0) {
        const rawDataStr = this.buffer.subarray(0, this.pending.dataLength).toString("utf8");
        cursor = this.pending.dataLength;
        let extraData: unknown;
        try {
          extraData = JSON.parse(rawDataStr);
        } catch {
          throw new Error("Malformed Wyoming trailing data JSON payload.");
        }
        if (typeof extraData === "object" && extraData !== null && !Array.isArray(extraData)) {
          mergedData = { ...mergedData, ...(extraData as Record<string, unknown>) };
          if (Buffer.byteLength(JSON.stringify(mergedData), "utf8") > MAX_DATA_BYTES) {
            throw new Error("Wyoming merged data payload exceeded maximum allowed size.");
          }
        }
      }

      let payload: Buffer | undefined;
      if (this.pending.payloadLength > 0) {
        payload = Buffer.from(this.buffer.subarray(cursor, cursor + this.pending.payloadLength));
      }
      this.buffer = this.buffer.subarray(needed);

      events.push({
        type: this.pending.type,
        ...(this.pending.version ? { version: this.pending.version } : {}),
        ...(Object.keys(mergedData).length > 0 ? { data: mergedData } : {}),
        ...(payload ? { payload } : {}),
      });
      this.pending = null;
    }

    return events;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
    this.pending = null;
  }
}

/**
 * Authenticated, loopback/LAN-only Wyoming Protocol TCP server bridging ESP32 / Raspberry Pi
 * voice satellites to Astra Navi's ASR, TTS, and `LocalEventBus`.
 */
export class WyomingBridgeServer {
  private readonly host: string;
  private readonly lanOptIn: boolean;
  private readonly requestedPort: number;
  private readonly bus?: LocalEventBus;
  private readonly info: WyomingServiceInfo;
  private readonly tokenRegistry: ListenerTokenRegistry;
  private readonly maxConnections: number;
  private readonly maxConnectionsPerIp: number;
  private readonly authTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxTtsAudioBytes: number;
  private readonly maxTranscriptBytes: number;
  private readonly maxSocketBackpressureBytes: number;
  private readonly preAuthLimiter: PerClientRateLimiter;
  private readonly controlLimiter: PerClientRateLimiter;
  private readonly frameLimiter: PerClientRateLimiter;
  private readonly onTranscribe?: WyomingBridgeOptions["onTranscribe"];
  private readonly onSynthesize?: WyomingBridgeOptions["onSynthesize"];
  private readonly onSatelliteEvent?: WyomingBridgeOptions["onSatelliteEvent"];
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly drainingSockets = new Set<Socket>();
  private readonly socketIps = new Map<Socket, string>();

  constructor(options: WyomingBridgeOptions = {}) {
    const rawHost = (options.host ?? "127.0.0.1").trim();
    this.lanOptIn = options.lanOptIn ?? false;
    const bindCheck = validateListenerBindHost("wyoming", rawHost, {
      lanOptIn: this.lanOptIn,
    });
    if (!bindCheck.ok) {
      throw new Error(
        `Refused non-LAN Wyoming bind host "${rawHost}": ${bindCheck.reason}`,
      );
    }
    this.host = bindCheck.host;
    this.requestedPort = options.port ?? 10_700;

    const tokenEntries: ListenerTokenInput[] = [];
    for (const entry of options.tokens ?? []) {
      if (typeof entry === "string") {
        tokenEntries.push({ token: entry });
      } else {
        tokenEntries.push(entry);
      }
    }
    if (options.authToken && options.authToken.trim()) {
      tokenEntries.push({
        id: "wyoming_primary",
        label: "Wyoming Auth Token",
        token: options.authToken.trim(),
      });
    }
    if (options.psk && options.psk.trim()) {
      tokenEntries.push({
        id: "wyoming_psk",
        label: "Wyoming PSK",
        token: options.psk.trim(),
      });
    }
    if (tokenEntries.length === 0) {
      throw new Error("WyomingBridgeServer requires an explicit non-empty authToken, psk, or tokens list.");
    }
    this.tokenRegistry = new ListenerTokenRegistry(tokenEntries, {
      defaultScopes: ["wyoming:satellite"],
    });

    this.maxConnections = Math.max(1, Math.trunc(options.maxConnections ?? DEFAULT_MAX_CONNECTIONS));
    this.maxConnectionsPerIp = Math.max(
      1,
      Math.trunc(options.maxConnectionsPerIp ?? DEFAULT_MAX_CONNECTIONS_PER_IP),
    );
    this.authTimeoutMs = Math.max(50, Math.trunc(options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS));
    this.idleTimeoutMs = Math.max(50, Math.trunc(options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS));
    this.requestTimeoutMs = Math.max(50, Math.trunc(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
    this.maxResponseBytes = Math.max(
      1024,
      Math.trunc(options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES),
    );
    this.maxTtsAudioBytes = Math.max(
      1024,
      Math.trunc(options.maxTtsAudioBytes ?? DEFAULT_MAX_TTS_AUDIO_BYTES),
    );
    this.maxTranscriptBytes = Math.max(
      256,
      Math.trunc(options.maxTranscriptBytes ?? DEFAULT_MAX_TRANSCRIPT_BYTES),
    );
    this.maxSocketBackpressureBytes = Math.max(
      1024,
      Math.trunc(options.maxSocketBackpressureBytes ?? DEFAULT_MAX_BACKPRESSURE_BYTES),
    );

    const rateLimitPerMinute = Math.max(
      1,
      Math.trunc(options.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MIN),
    );
    const maxFramesPerMinute = Math.max(
      rateLimitPerMinute,
      Math.trunc(options.maxFramesPerMinute ?? DEFAULT_MAX_FRAMES_PER_MIN),
    );
    this.preAuthLimiter = new PerClientRateLimiter({
      limit: Math.max(rateLimitPerMinute, 30),
      windowMs: 60_000,
      now: options.rateLimitNow,
    });
    this.controlLimiter = new PerClientRateLimiter({
      limit: rateLimitPerMinute,
      windowMs: 60_000,
      now: options.rateLimitNow,
    });
    this.frameLimiter = new PerClientRateLimiter({
      limit: maxFramesPerMinute,
      windowMs: 60_000,
      now: options.rateLimitNow,
    });

    this.bus = options.bus;
    this.info = {
      name: options.info?.name ?? "Astra Navi Wyoming Bridge",
      description:
        options.info?.description ??
        "Local-first Wyoming ASR/TTS/Satellite bridge for ESP32 and Raspberry Pi voice satellites.",
      version: options.info?.version ?? "1.0.0",
      languages: options.info?.languages ?? ["en", "ja", "zh"],
      voices: options.info?.voices ?? [
        { name: "astra", languages: ["en", "ja", "zh"], description: "Astra Navi voice" },
      ],
      wakeWords: options.info?.wakeWords ?? ["astra"],
    };
    this.onTranscribe = options.onTranscribe;
    this.onSynthesize = options.onSynthesize;
    this.onSatelliteEvent = options.onSatelliteEvent;
  }

  isRemoteAddressAllowed(rawAddress: string | undefined): boolean {
    const remoteIp = normalizeClientIp(rawAddress);
    if (!remoteIp || remoteIp === "unknown") return false;
    if (!this.lanOptIn) {
      return isStrictLoopbackHost(remoteIp);
    }
    return isStrictLoopbackHost(remoteIp) || isPrivateLanHost(remoteIp);
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) {
      const addr = this.server.address() as AddressInfo | null;
      return { host: this.host, port: addr?.port ?? this.requestedPort };
    }
    if (this.tokenRegistry.size === 0) {
      throw new Error("WyomingBridgeServer requires an explicit non-empty authToken, psk, or tokens list.");
    }
    const bindCheck = validateListenerBindHost("wyoming", this.host, {
      lanOptIn: this.lanOptIn,
    });
    if (!bindCheck.ok) {
      throw new Error(`Refused Wyoming bind host "${this.host}": ${bindCheck.reason}`);
    }
    const server = createServer((socket) => this.handleConnection(socket));
    server.maxConnections = this.maxConnections;
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address() as AddressInfo;
    return { host: this.host, port: addr.port };
  }

  address(): { host: string; port: number } | null {
    if (!this.server) return null;
    const addr = this.server.address() as AddressInfo | null;
    return addr ? { host: this.host, port: addr.port } : null;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of this.sockets) {
      socket.destroy();
    }
    for (const socket of this.drainingSockets) {
      socket.destroy();
    }
    this.sockets.clear();
    this.drainingSockets.clear();
    this.socketIps.clear();
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private buildInfoEvent(): WyomingEvent {
    const attribution = {
      name: "Astra Navi",
      url: "https://github.com/bwiemz/astra-navi-desktop",
    };
    return {
      type: "info",
      data: {
        asr: [
          {
            name: "astra-asr",
            description: this.info.description,
            installed: true,
            version: this.info.version,
            attribution,
            models: [
              {
                name: "astra-multilingual-asr",
                description: "Local Moonshine / Qwen3-ASR bridge",
                installed: true,
                version: this.info.version,
                attribution,
                languages: [...this.info.languages],
              },
            ],
          },
        ],
        tts: [
          {
            name: "astra-tts",
            description: this.info.description,
            installed: true,
            version: this.info.version,
            attribution,
            voices: (this.info.voices ?? []).map((v) => ({
              name: v.name,
              description: v.description ?? v.name,
              installed: true,
              version: this.info.version,
              attribution,
              languages: [...v.languages],
            })),
          },
        ],
        satellite: {
          name: this.info.name,
          description: this.info.description,
          installed: true,
          version: this.info.version,
          attribution,
          area: "lan-home",
          active_wake_words: [...(this.info.wakeWords ?? [])],
        },
      },
    };
  }

  private handleConnection(socket: Socket): void {
    const remoteIp = normalizeClientIp(socket.remoteAddress);
    if (!this.isRemoteAddressAllowed(socket.remoteAddress)) {
      socket.destroy();
      return;
    }

    if (this.sockets.size >= this.maxConnections) {
      socket.destroy();
      return;
    }
    let ipConnCount = 0;
    for (const ip of this.socketIps.values()) {
      if (ip === remoteIp) ipConnCount += 1;
    }
    if (ipConnCount >= this.maxConnectionsPerIp) {
      socket.destroy();
      return;
    }

    const connRate = this.preAuthLimiter.consume(`ip:${remoteIp}`);
    if (!connRate.allowed) {
      this.drainingSockets.add(socket);
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      const finishDrain = (): void => {
        if (drainTimer) {
          clearTimeout(drainTimer);
          drainTimer = null;
        }
        this.drainingSockets.delete(socket);
      };
      socket.once("close", finishDrain);
      socket.on("error", () => {
        finishDrain();
        if (!socket.destroyed) socket.destroy();
      });
      if (!socket.destroyed && socket.writable) {
        drainTimer = setTimeout(() => {
          drainTimer = null;
          if (!socket.destroyed) socket.destroy();
        }, 250);
        drainTimer.unref?.();
        try {
          socket.end(
            encodeWyomingEvent({
              type: "error",
              data: { code: "rate_limited", text: "Wyoming connection rate limit exceeded." },
            }),
          );
        } catch {
          finishDrain();
          socket.destroy();
        }
      } else {
        finishDrain();
        socket.destroy();
      }
      return;
    }

    this.sockets.add(socket);
    this.socketIps.set(socket, remoteIp);

    const parser = new WyomingFrameParser();
    let audioChunks: Buffer[] = [];
    let audioBytes = 0;
    let audioFormat: WyomingAudioFormat = { rate: 16_000, width: 2, channels: 1 };
    let pendingLanguage: string | undefined;
    let chain: Promise<void> = Promise.resolve();
    let authenticated = false;
    let verifiedToken: VerifiedListenerToken | null = null;
    let closed = false;
    let pendingFrames = 0;
    let authTimer: ReturnType<typeof setTimeout> | null = null;
    let forceDestroyTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      closed = true;
      if (authTimer) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      if (forceDestroyTimer) {
        clearTimeout(forceDestroyTimer);
        forceDestroyTimer = null;
      }
      this.sockets.delete(socket);
      this.socketIps.delete(socket);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);

    const writeEvent = (ev: WyomingEvent): boolean => {
      if (socket.destroyed || !socket.writable) return false;
      if (socket.writableLength > this.maxSocketBackpressureBytes) {
        closed = true;
        socket.destroy();
        return false;
      }
      const encoded = encodeWyomingEvent(ev);
      if (encoded.length > this.maxResponseBytes) {
        if (ev.type !== "error") {
          const errBuf = encodeWyomingEvent({
            type: "error",
            data: { code: "response_too_large", text: "Wyoming response exceeded maximum size." },
          });
          if (errBuf.length <= this.maxResponseBytes) {
            socket.write(errBuf);
          }
        }
        return false;
      }
      socket.write(encoded);
      return true;
    };

    const closeSocketWithFrame = (ev: WyomingEvent): void => {
      if (closed) return;
      closed = true;
      if (authTimer) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      if (!socket.destroyed && socket.writable) {
        if (!forceDestroyTimer) {
          forceDestroyTimer = setTimeout(() => {
            forceDestroyTimer = null;
            if (!socket.destroyed) {
              socket.destroy();
            }
          }, 250);
          forceDestroyTimer.unref?.();
        }
        try {
          socket.end(encodeWyomingEvent(ev));
        } catch {
          if (forceDestroyTimer) {
            clearTimeout(forceDestroyTimer);
            forceDestroyTimer = null;
          }
          socket.destroy();
        }
      } else {
        socket.destroy();
      }
    };

    authTimer = setTimeout(() => {
      if (!authenticated && !closed) {
        closeSocketWithFrame({
          type: "error",
          data: { code: "auth_timeout", text: "Wyoming authentication timed out." },
        });
      }
    }, this.authTimeoutMs);
    authTimer.unref?.();

    socket.setTimeout(this.idleTimeoutMs);
    socket.on("timeout", () => {
      closed = true;
      socket.destroy();
    });

    const extractAuthCandidate = (data?: Record<string, unknown>): string | null => {
      if (!data) return null;
      for (const field of ["token", "authToken", "psk", "bearerToken"]) {
        const val = data[field];
        if (typeof val === "string" && val.trim().length > 0) {
          return val.trim();
        }
      }
      const authz = data["authorization"];
      if (typeof authz === "string") {
        return extractBearerToken(authz);
      }
      return null;
    };

    const processEvent = async (ev: WyomingEvent): Promise<void> => {
      if (closed) return;

      if (!authenticated) {
        const preAuthRate = this.preAuthLimiter.consume(`ip:${remoteIp}`);
        if (!preAuthRate.allowed) {
          closeSocketWithFrame({
            type: "error",
            data: { code: "rate_limited", text: "Wyoming authentication rate limit exceeded." },
          });
          return;
        }
        if (ev.type !== "auth" && ev.type !== "authenticate") {
          closeSocketWithFrame({
            type: "error",
            data: { code: "unauthorized", text: "Wyoming authentication required." },
          });
          return;
        }
        const candidate = extractAuthCandidate(ev.data);
        const verified = this.tokenRegistry.verify(candidate);
        if (!verified) {
          closeSocketWithFrame({
            type: "error",
            data: { code: "unauthorized", text: "Invalid Wyoming authentication credentials." },
          });
          return;
        }
        if (authTimer) {
          clearTimeout(authTimer);
          authTimer = null;
        }
        authenticated = true;
        verifiedToken = verified;
        writeEvent({
          type: "auth-ok",
          data: { authenticated: true, tokenId: verified.id },
        });
        return;
      }

      if (ev.type === "auth" || ev.type === "authenticate") {
        writeEvent({
          type: "auth-ok",
          data: { authenticated: true, tokenId: verifiedToken?.id ?? "unknown" },
        });
        return;
      }

      const clientKey = `ip:${remoteIp}|tok:${verifiedToken?.id ?? "unknown"}`;
      const limiter = ev.type === "audio-chunk" ? this.frameLimiter : this.controlLimiter;
      const rate = limiter.consume(clientKey);
      if (!rate.allowed) {
        closeSocketWithFrame({
          type: "error",
          data: { code: "rate_limited", text: "Wyoming rate limit exceeded." },
        });
        return;
      }

      this.onSatelliteEvent?.(ev, remoteIp);
      if (this.bus) {
        this.bus.emit({
          source: "mqtt",
          topic: `wyoming/${ev.type}`,
          payload: {
            type: ev.type,
            remoteIp,
            data: scrubSecretsRecursive(ev.data ?? {}, withoutSecrets),
            payloadBytes: ev.payload?.length ?? 0,
          },
        });
      }

      switch (ev.type) {
        case "describe": {
          writeEvent(this.buildInfoEvent());
          return;
        }
        case "ping": {
          writeEvent({
            type: "pong",
            data: ev.data?.["text"] ? { text: String(ev.data["text"]) } : {},
          });
          return;
        }
        case "transcribe": {
          audioChunks = [];
          audioBytes = 0;
          pendingLanguage =
            typeof ev.data?.["language"] === "string" ? ev.data["language"] : undefined;
          return;
        }
        case "audio-start": {
          audioChunks = [];
          audioBytes = 0;
          audioFormat = {
            rate: Number(ev.data?.["rate"] ?? 16_000) || 16_000,
            width: Number(ev.data?.["width"] ?? 2) || 2,
            channels: Number(ev.data?.["channels"] ?? 1) || 1,
          };
          return;
        }
        case "audio-chunk": {
          if (ev.payload && ev.payload.length > 0) {
            if (audioBytes + ev.payload.length > MAX_UTTERANCE_AUDIO_BYTES) {
              writeEvent({
                type: "error",
                data: {
                  code: "audio_too_large",
                  text: "Satellite utterance audio exceeded maximum buffer size.",
                },
              });
              audioChunks = [];
              audioBytes = 0;
              return;
            }
            audioChunks.push(ev.payload);
            audioBytes += ev.payload.length;
          }
          return;
        }
        case "audio-stop": {
          const combined = Buffer.concat(audioChunks);
          audioChunks = [];
          audioBytes = 0;
          let result: { text: string; language?: string };
          try {
            result = this.onTranscribe
              ? await withDeadline(
                  this.onTranscribe(combined, audioFormat, {
                    language: pendingLanguage,
                    remoteAddress: remoteIp,
                  }),
                  this.requestTimeoutMs,
                  "Wyoming transcribe request timed out.",
                )
              : { text: "" };
          } catch (err) {
            const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
            writeEvent({
              type: "error",
              data: {
                code: msg.includes("timed out") ? "request_timeout" : "handler_error",
                text: msg,
              },
            });
            return;
          }
          if (Buffer.byteLength(result.text, "utf8") > this.maxTranscriptBytes) {
            writeEvent({
              type: "error",
              data: {
                code: "response_too_large",
                text: "Transcript exceeded maximum response size.",
              },
            });
            return;
          }
          writeEvent({
            type: "transcript",
            data: {
              text: result.text,
              ...(result.language ? { language: result.language } : {}),
            },
          });
          return;
        }
        case "synthesize": {
          const text = typeof ev.data?.["text"] === "string" ? ev.data["text"].trim() : "";
          const voiceData = ev.data?.["voice"] as { name?: string; language?: string } | undefined;
          if (!text) {
            writeEvent({
              type: "error",
              data: { code: "empty_text", text: "synthesize requires non-empty text." },
            });
            return;
          }
          let synth: { audioPcm: Buffer; format: WyomingAudioFormat };
          try {
            synth = this.onSynthesize
              ? await withDeadline(
                  this.onSynthesize(text, {
                    voice: typeof voiceData?.name === "string" ? voiceData.name : undefined,
                    language: typeof voiceData?.language === "string" ? voiceData.language : undefined,
                    remoteAddress: remoteIp,
                  }),
                  this.requestTimeoutMs,
                  "Wyoming synthesize request timed out.",
                )
              : {
                  audioPcm: Buffer.alloc(0),
                  format: { rate: 24_000, width: 2, channels: 1 },
                };
          } catch (err) {
            const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
            writeEvent({
              type: "error",
              data: {
                code: msg.includes("timed out") ? "request_timeout" : "handler_error",
                text: msg,
              },
            });
            return;
          }
          if (synth.audioPcm.length > this.maxTtsAudioBytes || synth.audioPcm.length > this.maxResponseBytes) {
            writeEvent({
              type: "error",
              data: {
                code: "response_too_large",
                text: "Synthesized audio exceeded maximum response size.",
              },
            });
            return;
          }
          writeEvent({
            type: "audio-start",
            data: {
              rate: synth.format.rate,
              width: synth.format.width,
              channels: synth.format.channels,
            },
          });
          const chunkSize = 16_384;
          for (let off = 0; off < synth.audioPcm.length; off += chunkSize) {
            const slice = synth.audioPcm.subarray(off, Math.min(synth.audioPcm.length, off + chunkSize));
            if (
              !writeEvent({
                type: "audio-chunk",
                data: {
                  rate: synth.format.rate,
                  width: synth.format.width,
                  channels: synth.format.channels,
                },
                payload: slice,
              })
            ) {
              return;
            }
          }
          writeEvent({ type: "audio-stop" });
          return;
        }
        default:
          return;
      }
    };

    socket.on("data", (chunk: Buffer) => {
      if (closed) return;
      let events: WyomingEvent[];
      try {
        events = parser.push(chunk);
      } catch (err) {
        closeSocketWithFrame({
          type: "error",
          data: {
            code: "protocol_error",
            text: withoutSecrets(err instanceof Error ? err.message : "Invalid Wyoming frame."),
          },
        });
        return;
      }
      for (const ev of events) {
        if (closed) break;
        if (pendingFrames >= DEFAULT_MAX_PENDING_FRAMES) {
          closeSocketWithFrame({
            type: "error",
            data: { code: "rate_limited", text: "Too many queued Wyoming frames." },
          });
          return;
        }
        pendingFrames += 1;
        chain = chain
          .then(() => processEvent(ev))
          .catch((err: unknown) => {
            writeEvent({
              type: "error",
              data: {
                code: "handler_error",
                text: withoutSecrets(err instanceof Error ? err.message : String(err)),
              },
            });
          })
          .finally(() => {
            pendingFrames = Math.max(0, pendingFrames - 1);
          });
      }
    });
  }
}

export interface WyomingTcpClientOptions {
  authToken?: string;
  psk?: string;
  maxResponseAudioBytes?: number;
  maxQueueSize?: number;
}

/** Lightweight loopback/LAN-only Wyoming TCP client for satellites and integration verification. */
export class WyomingTcpClient {
  private readonly host: string;
  private readonly port: number;
  private readonly authToken?: string;
  private readonly maxResponseAudioBytes: number;
  private readonly maxQueueSize: number;
  private socket: Socket | null = null;
  private readonly parser = new WyomingFrameParser();
  private readonly queue: WyomingEvent[] = [];
  private readonly waiters: { resolve: (ev: WyomingEvent) => void; reject: (err: Error) => void }[] = [];
  private streamError: Error | null = null;

  constructor(host: string, port: number, options: WyomingTcpClientOptions = {}) {
    if (!isStrictLoopbackHost(host) && !isPrivateLanHost(host)) {
      throw new Error(`Refused non-LAN Wyoming server host "${host}".`);
    }
    this.host = host;
    this.port = port;
    this.authToken = options.authToken?.trim() || options.psk?.trim() || undefined;
    this.maxResponseAudioBytes = Math.max(
      1024,
      Math.trunc(options.maxResponseAudioBytes ?? DEFAULT_MAX_TTS_AUDIO_BYTES),
    );
    this.maxQueueSize = Math.max(8, Math.trunc(options.maxQueueSize ?? 512));
  }

  private rejectAllWaiters(err: Error): void {
    this.streamError = err;
    while (this.waiters.length > 0) {
      const w = this.waiters.shift();
      w?.reject(err);
    }
  }

  async connect(timeoutMs = 5_000): Promise<void> {
    if (this.socket) return;
    this.streamError = null;
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`Timed out connecting to Wyoming server ${this.host}:${this.port}.`));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        this.socket = socket;
        socket.on("data", (chunk: Buffer) => {
          let events: WyomingEvent[];
          try {
            events = this.parser.push(chunk);
          } catch (err) {
            const parseErr = err instanceof Error ? err : new Error(String(err));
            this.rejectAllWaiters(parseErr);
            socket.destroy();
            return;
          }
          for (const ev of events) {
            const waiter = this.waiters.shift();
            if (waiter) {
              waiter.resolve(ev);
            } else if (this.queue.length < this.maxQueueSize) {
              this.queue.push(ev);
            } else {
              this.rejectAllWaiters(new Error("WyomingTcpClient receive queue overflow."));
              socket.destroy();
              return;
            }
          }
        });
        socket.on("close", () => {
          this.rejectAllWaiters(new Error("Wyoming connection closed."));
        });
        socket.on("error", (err) => {
          this.rejectAllWaiters(err instanceof Error ? err : new Error(String(err)));
        });
        resolve();
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    if (this.authToken) {
      await this.authenticate(this.authToken);
    }
  }

  async authenticate(token?: string): Promise<WyomingEvent> {
    const secret = token?.trim() || this.authToken;
    if (!secret) {
      throw new Error("WyomingTcpClient.authenticate requires a non-empty authToken.");
    }
    this.send({ type: "auth", data: { token: secret } });
    const reply = await this.nextEvent();
    if (reply.type === "error") {
      throw new Error(`Wyoming auth failed: ${String(reply.data?.["text"] ?? "unauthorized")}`);
    }
    return reply;
  }

  send(event: WyomingEvent): void {
    if (!this.socket || this.socket.destroyed) throw new Error("WyomingTcpClient is not connected.");
    this.socket.write(encodeWyomingEvent(event));
  }

  async nextEvent(timeoutMs = 5_000): Promise<WyomingEvent> {
    const queued = this.queue.shift();
    if (queued) return queued;
    if (this.streamError) throw this.streamError;
    return new Promise<WyomingEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === onResolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error("Timed out waiting for Wyoming response event."));
      }, timeoutMs);
      const onResolve = (ev: WyomingEvent): void => {
        clearTimeout(timer);
        resolve(ev);
      };
      const onReject = (err: Error): void => {
        clearTimeout(timer);
        reject(err);
      };
      this.waiters.push({ resolve: onResolve, reject: onReject });
    });
  }

  async describe(): Promise<WyomingEvent> {
    this.send({ type: "describe" });
    return this.nextEvent();
  }

  async transcribe(
    audioPcm: Buffer,
    format: WyomingAudioFormat = { rate: 16_000, width: 2, channels: 1 },
    language?: string,
  ): Promise<WyomingEvent> {
    this.send({
      type: "transcribe",
      ...(language ? { data: { language } } : {}),
    });
    this.send({ type: "audio-start", data: { ...format } });
    this.send({ type: "audio-chunk", data: { ...format }, payload: audioPcm });
    this.send({ type: "audio-stop" });
    return this.nextEvent();
  }

  async synthesize(
    text: string,
    voice?: { name?: string; language?: string },
  ): Promise<{ format: WyomingAudioFormat; audioPcm: Buffer }> {
    this.send({
      type: "synthesize",
      data: { text, ...(voice ? { voice } : {}) },
    });
    let format: WyomingAudioFormat = { rate: 24_000, width: 2, channels: 1 };
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for (;;) {
      const ev = await this.nextEvent();
      if (ev.type === "error") {
        throw new Error(`Wyoming synthesize error: ${String(ev.data?.["text"] ?? "unknown")}`);
      }
      if (ev.type === "audio-start") {
        format = {
          rate: Number(ev.data?.["rate"] ?? 24_000),
          width: Number(ev.data?.["width"] ?? 2),
          channels: Number(ev.data?.["channels"] ?? 1),
        };
      } else if (ev.type === "audio-chunk" && ev.payload) {
        totalBytes += ev.payload.length;
        if (totalBytes > this.maxResponseAudioBytes) {
          throw new Error("Wyoming synthesize audio response exceeded maximum allowed bytes.");
        }
        chunks.push(ev.payload);
      } else if (ev.type === "audio-stop") {
        return { format, audioPcm: Buffer.concat(chunks) };
      }
    }
  }

  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    if (socket.destroyed) return;
    await new Promise<void>((resolve) => {
      socket.once("close", () => resolve());
      socket.end();
    });
  }
}
