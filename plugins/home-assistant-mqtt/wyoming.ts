import {
  createConnection,
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from "node:net";
import type { LocalEventBus } from "../../src/core/eventBus.ts";
import { validateListenerBindHost } from "../../src/core/listenerSecurity.ts";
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
 * - Binds strictly to a private LAN or loopback address (`isPrivateLanHost`).
 * - Immediately closes any TCP socket whose `remoteAddress` is not a private LAN/loopback host.
 * - Caps header line length, JSON data length, binary chunk length, and buffered audio bytes
 *   to prevent memory exhaustion from malformed satellite traffic.
 */

export const WYOMING_PROTOCOL_VERSION = "1.5.2";

const MAX_HEADER_LINE_BYTES = 16 * 1024;
const MAX_DATA_BYTES = 64 * 1024;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_UTTERANCE_AUDIO_BYTES = 10 * 1024 * 1024;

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

function normalizeRemoteIp(raw: string | undefined): string {
  if (!raw) return "";
  return raw.trim().replace(/^::ffff:/i, "");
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
        this.pending = {
          type: parsed["type"].trim(),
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
 * LAN-only Wyoming Protocol TCP server bridging ESP32 / Raspberry Pi voice satellites
 * to Astra Navi's ASR, TTS, and `LocalEventBus`.
 */
export class WyomingBridgeServer {
  private readonly host: string;
  private readonly lanOptIn: boolean;
  private readonly requestedPort: number;
  private readonly bus?: LocalEventBus;
  private readonly info: WyomingServiceInfo;
  private readonly onTranscribe?: WyomingBridgeOptions["onTranscribe"];
  private readonly onSynthesize?: WyomingBridgeOptions["onSynthesize"];
  private readonly onSatelliteEvent?: WyomingBridgeOptions["onSatelliteEvent"];
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();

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

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) {
      const addr = this.server.address() as AddressInfo | null;
      return { host: this.host, port: addr?.port ?? this.requestedPort };
    }
    const bindCheck = validateListenerBindHost("wyoming", this.host, {
      lanOptIn: this.lanOptIn,
    });
    if (!bindCheck.ok) {
      throw new Error(`Refused Wyoming bind host "${this.host}": ${bindCheck.reason}`);
    }
    const server = createServer((socket) => this.handleConnection(socket));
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
    this.sockets.clear();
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
    const remoteIp = normalizeRemoteIp(socket.remoteAddress);
    if (!remoteIp || !isPrivateLanHost(remoteIp)) {
      socket.destroy();
      return;
    }

    this.sockets.add(socket);
    const parser = new WyomingFrameParser();
    let audioChunks: Buffer[] = [];
    let audioBytes = 0;
    let audioFormat: WyomingAudioFormat = { rate: 16_000, width: 2, channels: 1 };
    let pendingLanguage: string | undefined;
    let chain: Promise<void> = Promise.resolve();

    const writeEvent = (ev: WyomingEvent): void => {
      if (!socket.destroyed && socket.writable) {
        socket.write(encodeWyomingEvent(ev));
      }
    };

    const processEvent = async (ev: WyomingEvent): Promise<void> => {
      this.onSatelliteEvent?.(ev, remoteIp);
      if (this.bus) {
        this.bus.emit({
          source: "mqtt",
          topic: `wyoming/${ev.type}`,
          payload: {
            type: ev.type,
            remoteIp,
            data: ev.data ?? {},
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
          const result = this.onTranscribe
            ? await this.onTranscribe(combined, audioFormat, {
                language: pendingLanguage,
                remoteAddress: remoteIp,
              })
            : { text: "" };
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
          const synth = this.onSynthesize
            ? await this.onSynthesize(text, {
                voice: typeof voiceData?.name === "string" ? voiceData.name : undefined,
                language: typeof voiceData?.language === "string" ? voiceData.language : undefined,
                remoteAddress: remoteIp,
              })
            : {
                audioPcm: Buffer.alloc(0),
                format: { rate: 24_000, width: 2, channels: 1 },
              };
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
            writeEvent({
              type: "audio-chunk",
              data: {
                rate: synth.format.rate,
                width: synth.format.width,
                channels: synth.format.channels,
              },
              payload: slice,
            });
          }
          writeEvent({ type: "audio-stop" });
          return;
        }
        default:
          return;
      }
    };

    socket.on("data", (chunk: Buffer) => {
      let events: WyomingEvent[];
      try {
        events = parser.push(chunk);
      } catch (err) {
        writeEvent({
          type: "error",
          data: {
            code: "protocol_error",
            text: err instanceof Error ? err.message : "Invalid Wyoming frame.",
          },
        });
        socket.end();
        return;
      }
      for (const ev of events) {
        chain = chain
          .then(() => processEvent(ev))
          .catch((err: unknown) => {
            writeEvent({
              type: "error",
              data: {
                code: "handler_error",
                text: err instanceof Error ? err.message : String(err),
              },
            });
          });
      }
    });

    const cleanup = (): void => {
      this.sockets.delete(socket);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  }
}

/** Lightweight LAN-only Wyoming TCP client for satellites and integration verification. */
export class WyomingTcpClient {
  private readonly host: string;
  private readonly port: number;
  private socket: Socket | null = null;
  private readonly parser = new WyomingFrameParser();
  private readonly queue: WyomingEvent[] = [];
  private readonly waiters: ((ev: WyomingEvent) => void)[] = [];

  constructor(host: string, port: number) {
    if (!isPrivateLanHost(host)) {
      throw new Error(`Refused non-LAN Wyoming server host "${host}".`);
    }
    this.host = host;
    this.port = port;
  }

  async connect(timeoutMs = 5_000): Promise<void> {
    if (this.socket) return;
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
          for (const ev of this.parser.push(chunk)) {
            const waiter = this.waiters.shift();
            if (waiter) waiter(ev);
            else this.queue.push(ev);
          }
        });
        resolve();
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  send(event: WyomingEvent): void {
    if (!this.socket) throw new Error("WyomingTcpClient is not connected.");
    this.socket.write(encodeWyomingEvent(event));
  }

  async nextEvent(timeoutMs = 5_000): Promise<WyomingEvent> {
    const queued = this.queue.shift();
    if (queued) return queued;
    return new Promise<WyomingEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onEvent);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error("Timed out waiting for Wyoming response event."));
      }, timeoutMs);
      const onEvent = (ev: WyomingEvent): void => {
        clearTimeout(timer);
        resolve(ev);
      };
      this.waiters.push(onEvent);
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
    await new Promise<void>((resolve) => {
      socket.once("close", () => resolve());
      socket.end();
    });
  }
}
