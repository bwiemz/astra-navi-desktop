import { execFile } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";

const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

export interface RawHttpOptions {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS" | "HEAD";
  readonly headers?: Readonly<Record<string, string>>;
  readonly bearerToken?: string;
  readonly body?: unknown;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface RawHttpResponse<T = unknown> {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly bodyText: string;
  readonly bodyBytes: Buffer;
  json(): T;
}

export interface HttpsMtlsOptions extends RawHttpOptions {
  readonly caPem?: string;
  readonly certPem?: string;
  readonly keyPem?: string;
  readonly rejectUnauthorized?: boolean;
  readonly expectedCertSha256?: string;
}

export interface RawSocketHttpResult {
  readonly status: number;
  readonly rawHeaders: string;
  readonly body: string;
  readonly rawResponse: string;
}

export interface SseEvent {
  readonly event?: string;
  readonly id?: string;
  readonly data: string;
  json<T = unknown>(): T;
}

export interface SseClientHandle {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly events: readonly SseEvent[];
  waitForEvent(
    predicate: (ev: SseEvent) => boolean,
    timeoutMs?: number,
  ): Promise<SseEvent>;
  close(): Promise<void>;
}

export interface McpRpcResult {
  readonly status: number;
  readonly sessionId?: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Record<string, unknown>;
  readonly rawText: string;
}

export interface McpDriver {
  initialize(
    params?: Record<string, unknown>,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Promise<McpRpcResult>;
  rpc(
    method: string,
    params?: Record<string, unknown>,
    opts?: {
      readonly sessionId?: string | null;
      readonly headers?: Readonly<Record<string, string>>;
      readonly bearerToken?: string;
      readonly accept?: string;
    },
  ): Promise<McpRpcResult>;
  notify(
    method: string,
    params?: Record<string, unknown>,
    opts?: {
      readonly sessionId?: string | null;
      readonly headers?: Readonly<Record<string, string>>;
      readonly bearerToken?: string;
    },
  ): Promise<RawHttpResponse>;
  deleteSession(
    sessionId?: string,
    opts?: {
      readonly headers?: Readonly<Record<string, string>>;
      readonly bearerToken?: string;
    },
  ): Promise<RawHttpResponse>;
  openSse(opts?: {
    readonly headers?: Readonly<Record<string, string>>;
    readonly bearerToken?: string;
  }): Promise<SseClientHandle>;
  close(): Promise<void>;
}

export interface McpStdioDriver {
  rpc(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  notify(method: string, params?: Record<string, unknown>): void;
  close(): void;
}

export interface MtlsTestFixtures {
  readonly caCertPem: string;
  readonly caKeyPem: string;
  readonly serverCertPem: string;
  readonly serverKeyPem: string;
  readonly serverCertSha256: string;
  readonly clientCertPem: string;
  readonly clientKeyPem: string;
  readonly untrustedCertPem: string;
  readonly untrustedKeyPem: string;
}

export interface WyomingWireFrame {
  readonly type: string;
  readonly version?: string;
  readonly data?: Record<string, unknown>;
  readonly payload?: Buffer;
}

export interface WyomingDriver {
  connect(timeoutMs?: number): Promise<void>;
  sendFrame(frame: WyomingWireFrame, extraHeaderFields?: Readonly<Record<string, unknown>>): void;
  sendRawLine(rawLine: string, trailingBytes?: Buffer): void;
  nextFrame(timeoutMs?: number): Promise<WyomingWireFrame>;
  waitForClose(timeoutMs?: number): Promise<boolean>;
  close(): Promise<void>;
}

function hasHeaderIgnoreCase(headers: Readonly<Record<string, string>>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function serializeBody(
  body: unknown,
  headers: Record<string, string>,
): Buffer | undefined {
  if (body === undefined) return undefined;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (!hasHeaderIgnoreCase(headers, "content-type")) {
    headers["Content-Type"] = "application/json";
  }
  return Buffer.from(JSON.stringify(body), "utf8");
}

function normalizeSha256(raw: string): string {
  return raw.replace(/[:\s-]/g, "").toLowerCase();
}

function performHttpLikeRequest<T>(
  rawUrl: string,
  options: HttpsMtlsOptions,
): Promise<RawHttpResponse<T>> {
  const parsed = new URL(rawUrl);
  const isHttps = parsed.protocol === "https:";
  if (!isHttps && parsed.protocol !== "http:") {
    return Promise.reject(new Error(`Unsupported protocol "${parsed.protocol}" in "${rawUrl}".`));
  }

  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.bearerToken !== undefined && !hasHeaderIgnoreCase(headers, "authorization")) {
    headers["Authorization"] = `Bearer ${options.bearerToken}`;
  }
  const payload = serializeBody(options.body, headers);
  if (payload !== undefined && !hasHeaderIgnoreCase(headers, "content-length")) {
    headers["Content-Length"] = String(payload.byteLength);
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  return new Promise<RawHttpResponse<T>>((resolve, reject) => {
    let settled = false;
    let bodyWritten = false;

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      reject(err);
    };

    const req = isHttps
      ? httpsRequest(
          parsed,
          {
            method: options.method ?? "GET",
            headers,
            ca: options.caPem,
            cert: options.certPem,
            key: options.keyPem,
            rejectUnauthorized: options.rejectUnauthorized ?? true,
          },
          onResponse,
        )
      : httpRequest(
          parsed,
          {
            method: options.method ?? "GET",
            headers,
          },
          onResponse,
        );

    const timer = setTimeout(() => {
      fail(new Error(`HTTP request to ${rawUrl} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref();

    function writeRequestBody(): void {
      if (bodyWritten) return;
      bodyWritten = true;
      if (payload !== undefined) {
        req.write(payload);
      }
      req.end();
    }

    function onResponse(res: IncomingMessage): void {
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on("data", (chunk: Buffer) => {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxResponseBytes) {
          res.destroy();
          fail(new Error(`HTTP response exceeded maxResponseBytes (${maxResponseBytes}).`));
          return;
        }
        chunks.push(chunk);
      });

      res.once("end", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const bodyBytes = Buffer.concat(chunks);
        const bodyText = bodyBytes.toString("utf8");
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          bodyText,
          bodyBytes,
          json(): T {
            return JSON.parse(bodyText) as T;
          },
        });
      });

      res.once("error", (err) => {
        fail(err instanceof Error ? err : new Error(String(err)));
      });
    }

    req.once("error", (err) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });

    if (isHttps && options.expectedCertSha256) {
      const expectedHex = normalizeSha256(options.expectedCertSha256);
      req.once("socket", (rawSocket: Socket) => {
        const tlsSocket = rawSocket as TLSSocket;
        const verifyAndWrite = (): void => {
          const peerCert = tlsSocket.getPeerCertificate(false);
          const rawDer = peerCert?.raw;
          if (!rawDer || rawDer.byteLength === 0) {
            fail(new Error("TLS peer did not present a certificate for SHA-256 pinning."));
            return;
          }
          const actualHex = createHash("sha256").update(rawDer).digest("hex").toLowerCase();
          if (actualHex !== expectedHex) {
            fail(
              new Error(
                `TLS certificate fingerprint mismatch (expected ${expectedHex}, got ${actualHex}).`,
              ),
            );
            return;
          }
          writeRequestBody();
        };

        if (tlsSocket.authorized || tlsSocket.encrypted) {
          // If already connected on reused socket, verify immediately
          if ("getPeerCertificate" in tlsSocket && tlsSocket.getPeerCertificate(false)?.raw) {
            verifyAndWrite();
            return;
          }
        }
        tlsSocket.once("secureConnect", verifyAndWrite);
      });
    } else {
      writeRequestBody();
    }
  });
}

export function httpRequestRaw<T = unknown>(
  url: string,
  options: RawHttpOptions = {},
): Promise<RawHttpResponse<T>> {
  return performHttpLikeRequest<T>(url, options);
}

export function httpsMtlsRequest<T = unknown>(
  url: string,
  options: HttpsMtlsOptions = {},
): Promise<RawHttpResponse<T>> {
  return performHttpLikeRequest<T>(url, options);
}

export function rawSocketHttp(
  host: string,
  port: number,
  rawRequestLines: string,
  timeoutMs = 5_000,
): Promise<RawSocketHttpResult> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port });
    const chunks: Buffer[] = [];
    let settled = false;

    const parseRawResponse = (rawResponse: string): RawSocketHttpResult => {
      const sepIdx = rawResponse.indexOf("\r\n\r\n");
      const altIdx = sepIdx === -1 ? rawResponse.indexOf("\n\n") : sepIdx;
      const splitLen = sepIdx !== -1 ? 4 : 2;
      const rawHeaders = altIdx !== -1 ? rawResponse.slice(0, altIdx) : rawResponse;
      const body = altIdx !== -1 ? rawResponse.slice(altIdx + splitLen) : "";
      const firstLine = rawHeaders.split(/\r?\n/)[0] ?? "";
      const statusMatch = /^HTTP\/\d+\.\d+\s+(\d{3})\b/.exec(firstLine);
      const status = statusMatch?.[1] ? Number(statusMatch[1]) : 0;
      return { status, rawHeaders, body, rawResponse };
    };

    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      if (err) {
        reject(err);
        return;
      }
      resolve(parseRawResponse(Buffer.concat(chunks).toString("utf8")));
    };

    const timer = setTimeout(() => {
      if (chunks.length > 0) {
        finish();
      } else {
        finish(new Error(`rawSocketHttp timed out after ${timeoutMs}ms (${host}:${port}).`));
      }
    }, timeoutMs);
    timer.unref();

    socket.once("connect", () => {
      socket.write(rawRequestLines, "utf8");
    });

    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });

    socket.once("end", () => finish());
    socket.once("close", () => finish());
    socket.once("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
  });
}

function makeSseEvent(eventName: string | undefined, id: string | undefined, data: string): SseEvent {
  return {
    event: eventName,
    id,
    data,
    json<T = unknown>(): T {
      return JSON.parse(data) as T;
    },
  };
}

export function openSseClient(
  rawUrl: string,
  options: Omit<HttpsMtlsOptions, "method" | "body"> = {},
): Promise<SseClientHandle> {
  const parsed = new URL(rawUrl);
  const isHttps = parsed.protocol === "https:";
  if (!isHttps && parsed.protocol !== "http:") {
    return Promise.reject(new Error(`Unsupported SSE protocol "${parsed.protocol}".`));
  }

  const headers: Record<string, string> = {
    Accept: "text/event-stream",
    "Cache-Control": "no-cache",
    ...(options.headers ?? {}),
  };
  if (options.bearerToken !== undefined && !hasHeaderIgnoreCase(headers, "authorization")) {
    headers["Authorization"] = `Bearer ${options.bearerToken}`;
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;

  return new Promise<SseClientHandle>((resolveOpen, rejectOpen) => {
    let openSettled = false;
    let opened = false;
    let closed = false;
    let lineBuffer = "";
    let pendingCr = false;
    let currentEventName: string | undefined;
    let currentId: string | undefined;
    let currentDataLines: string[] = [];

    const events: SseEvent[] = [];
    const waiters: {
      predicate: (ev: SseEvent) => boolean;
      resolve: (ev: SseEvent) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }[] = [];

    const req = isHttps
      ? httpsRequest(parsed, {
          method: "GET",
          headers,
          ca: options.caPem,
          cert: options.certPem,
          key: options.keyPem,
          rejectUnauthorized: options.rejectUnauthorized ?? true,
        })
      : httpRequest(parsed, {
          method: "GET",
          headers,
        });

    const failOpen = (err: Error): void => {
      if (openSettled) return;
      openSettled = true;
      closed = true;
      clearTimeout(openTimer);
      req.destroy();
      rejectOpen(err);
    };

    const openTimer = setTimeout(() => {
      if (!opened) {
        failOpen(new Error(`SSE open timed out after ${timeoutMs}ms (${rawUrl}).`));
      }
    }, timeoutMs);
    openTimer.unref();

    const flushEvent = (): void => {
      if (currentDataLines.length === 0 && currentEventName === undefined && currentId === undefined) {
        return;
      }
      const ev = makeSseEvent(currentEventName, currentId, currentDataLines.join("\n"));
      currentEventName = undefined;
      currentId = undefined;
      currentDataLines = [];
      events.push(ev);

      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (!w) continue;
        try {
          if (w.predicate(ev)) {
            clearTimeout(w.timer);
            waiters.splice(i, 1);
            w.resolve(ev);
          }
        } catch (predErr) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.reject(predErr instanceof Error ? predErr : new Error(String(predErr)));
        }
      }
    };

    const processLine = (line: string): void => {
      if (line === "") {
        flushEvent();
        return;
      }
      if (line.startsWith(":")) return;
      const colonIdx = line.indexOf(":");
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") currentEventName = value;
      else if (field === "id") currentId = value;
      else if (field === "data") currentDataLines.push(value);
    };

    const feedChunk = (text: string): void => {
      for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (pendingCr) {
          pendingCr = false;
          if (ch === "\n") continue;
        }
        if (ch === "\r") {
          processLine(lineBuffer);
          lineBuffer = "";
          pendingCr = true;
        } else if (ch === "\n") {
          processLine(lineBuffer);
          lineBuffer = "";
        } else {
          lineBuffer += ch;
        }
      }
    };

    const rejectAllWaiters = (reason: Error): void => {
      while (waiters.length > 0) {
        const w = waiters.pop();
        if (w) {
          clearTimeout(w.timer);
          w.reject(reason);
        }
      }
    };

    const markClosed = (reasonMsg: string): void => {
      if (closed) return;
      closed = true;
      rejectAllWaiters(new Error(reasonMsg));
    };

    req.once("response", (res) => {
      if (openSettled) {
        res.destroy();
        return;
      }
      openSettled = true;
      opened = true;
      clearTimeout(openTimer);

      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        feedChunk(chunk);
      });
      res.once("end", () => {
        if (lineBuffer.length > 0) {
          processLine(lineBuffer);
          lineBuffer = "";
        }
        flushEvent();
        markClosed("SSE stream closed.");
      });
      res.once("close", () => {
        if (lineBuffer.length > 0) {
          processLine(lineBuffer);
          lineBuffer = "";
        }
        flushEvent();
        markClosed("SSE stream closed.");
      });
      res.once("error", (err) => {
        closed = true;
        rejectAllWaiters(err instanceof Error ? err : new Error(String(err)));
      });

      const close = (): Promise<void> => {
        closed = true;
        res.destroy();
        req.destroy();
        rejectAllWaiters(new Error("SSE stream closed."));
        return Promise.resolve();
      };

      const waitForEvent = (
        predicate: (ev: SseEvent) => boolean,
        waitTimeoutMs = 5_000,
      ): Promise<SseEvent> => {
        const existing = events.find(predicate);
        if (existing) return Promise.resolve(existing);
        if (closed) {
          return Promise.reject(new Error("SSE stream closed."));
        }
        return new Promise<SseEvent>((resolveEv, rejectEv) => {
          const timer = setTimeout(() => {
            const idx = waiters.findIndex((w) => w.resolve === resolveEv);
            if (idx !== -1) waiters.splice(idx, 1);
            rejectEv(new Error(`Timed out after ${waitTimeoutMs}ms waiting for SSE event.`));
          }, waitTimeoutMs);
          timer.unref();
          waiters.push({ predicate, resolve: resolveEv, reject: rejectEv, timer });
        });
      };

      resolveOpen({
        status: res.statusCode ?? 0,
        headers: res.headers,
        events,
        waitForEvent,
        close,
      });
    });

    req.once("error", (err) => {
      clearTimeout(openTimer);
      const wrapped = err instanceof Error ? err : new Error(String(err));
      if (!opened) {
        failOpen(wrapped);
      } else {
        closed = true;
        rejectAllWaiters(wrapped);
      }
    });

    if (isHttps && options.expectedCertSha256) {
      const expectedHex = normalizeSha256(options.expectedCertSha256);
      req.once("socket", (rawSocket: Socket) => {
        const tlsSocket = rawSocket as TLSSocket;
        const verifyAndSend = (): void => {
          const peerCert = tlsSocket.getPeerCertificate(false);
          const rawDer = peerCert?.raw;
          if (!rawDer || rawDer.byteLength === 0) {
            failOpen(new Error("TLS peer did not present a certificate for SHA-256 pinning."));
            return;
          }
          const actualHex = createHash("sha256").update(rawDer).digest("hex").toLowerCase();
          if (actualHex !== expectedHex) {
            failOpen(
              new Error(
                `TLS certificate fingerprint mismatch (expected ${expectedHex}, got ${actualHex}).`,
              ),
            );
            return;
          }
          req.end();
        };

        if (tlsSocket.authorized || tlsSocket.encrypted) {
          if ("getPeerCertificate" in tlsSocket && tlsSocket.getPeerCertificate(false)?.raw) {
            verifyAndSend();
            return;
          }
        }
        tlsSocket.once("secureConnect", verifyAndSend);
      });
    } else {
      req.end();
    }
  });
}

function parseMcpBodyText(rawText: string, contentType: string | undefined): Record<string, unknown> {
  const trimmed = rawText.trim();
  if (!trimmed) return {};
  if (contentType && contentType.toLowerCase().includes("text/event-stream")) {
    const eventsData: string[] = [];
    let currentDataLines: string[] = [];
    const flushEvent = (): void => {
      if (currentDataLines.length > 0) {
        eventsData.push(currentDataLines.join("\n"));
        currentDataLines = [];
      }
    };
    for (const line of rawText.split(/\r\n|\n|\r/)) {
      if (line === "") {
        flushEvent();
        continue;
      }
      if (line.startsWith(":")) continue;
      const colonIdx = line.indexOf(":");
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") {
        currentDataLines.push(value);
      }
    }
    flushEvent();
    const lastData = eventsData[eventsData.length - 1];
    if (lastData !== undefined && lastData.trim().length > 0) {
      try {
        return JSON.parse(lastData) as Record<string, unknown>;
      } catch {
        return { raw: lastData };
      }
    }
  }
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return { raw: trimmed };
  }
}

export function createMcpHttpDriver(
  baseUrl: string,
  defaults: {
    readonly bearerToken?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
  } = {},
): McpDriver {
  let nextId = 1;
  let activeSessionId: string | undefined;
  const openStreams: SseClientHandle[] = [];

  const buildHeaders = (
    extra?: Readonly<Record<string, string>>,
    sessionId?: string | null,
    accept = "application/json, text/event-stream",
  ): Record<string, string> => {
    const headers: Record<string, string> = {
      Accept: accept,
      ...(defaults.headers ?? {}),
      ...(extra ?? {}),
    };
    const effectiveSession = sessionId === null ? undefined : (sessionId ?? activeSessionId);
    if (effectiveSession && !hasHeaderIgnoreCase(headers, "mcp-session-id")) {
      headers["Mcp-Session-Id"] = effectiveSession;
    }
    return headers;
  };

  const rpc: McpDriver["rpc"] = async (method, params, opts = {}) => {
    const id = nextId;
    nextId += 1;
    const headers = buildHeaders(
      opts.headers,
      opts.sessionId,
      opts.accept ?? "application/json, text/event-stream",
    );
    const res = await httpRequestRaw(baseUrl, {
      method: "POST",
      headers,
      bearerToken: opts.bearerToken ?? defaults.bearerToken,
      body: {
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      },
      timeoutMs: defaults.timeoutMs,
    });
    const sessionHeader = res.headers["mcp-session-id"];
    const returnedSession = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
    if (returnedSession) {
      activeSessionId = returnedSession;
    }
    const contentTypeHeader = res.headers["content-type"];
    const contentType = Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader;
    return {
      status: res.status,
      sessionId: returnedSession,
      headers: res.headers,
      body: parseMcpBodyText(res.bodyText, contentType),
      rawText: res.bodyText,
    };
  };

  const initialize: McpDriver["initialize"] = async (params = {}, extraHeaders) => {
    return rpc(
      "initialize",
      {
        protocolVersion: "2026-07-28",
        capabilities: {},
        clientInfo: { name: "opaque-e2e-client", version: "1.0.0" },
        ...params,
      },
      { sessionId: null, headers: extraHeaders },
    );
  };

  const notify: McpDriver["notify"] = async (method, params, opts = {}) => {
    const headers = buildHeaders(opts.headers, opts.sessionId);
    return httpRequestRaw(baseUrl, {
      method: "POST",
      headers,
      bearerToken: opts.bearerToken ?? defaults.bearerToken,
      body: {
        jsonrpc: "2.0",
        method,
        ...(params !== undefined ? { params } : {}),
      },
      timeoutMs: defaults.timeoutMs,
    });
  };

  const deleteSession: McpDriver["deleteSession"] = async (sessionId, opts = {}) => {
    const headers = buildHeaders(opts.headers, sessionId ?? activeSessionId);
    return httpRequestRaw(baseUrl, {
      method: "DELETE",
      headers,
      bearerToken: opts.bearerToken ?? defaults.bearerToken,
      timeoutMs: defaults.timeoutMs,
    });
  };

  const openSse: McpDriver["openSse"] = async (opts = {}) => {
    const headers = buildHeaders(opts.headers, activeSessionId, "text/event-stream");
    const stream = await openSseClient(baseUrl, {
      headers,
      bearerToken: opts.bearerToken ?? defaults.bearerToken,
      timeoutMs: defaults.timeoutMs,
    });
    openStreams.push(stream);
    return stream;
  };

  const close = async (): Promise<void> => {
    while (openStreams.length > 0) {
      const stream = openStreams.pop();
      if (stream) {
        await stream.close();
      }
    }
  };

  return {
    initialize,
    rpc,
    notify,
    deleteSession,
    openSse,
    close,
  };
}

export function createMcpStdioDriver(
  stdin: NodeJS.WritableStream,
  stdout: NodeJS.ReadableStream,
  timeoutMs = 10_000,
): McpStdioDriver {
  let nextId = 1;
  let buffer = "";
  let closed = false;
  const pending = new Map<
    number,
    {
      resolve: (val: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const onData = (chunk: Buffer | string): void => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let nlIdx = buffer.indexOf("\n");
    while (nlIdx !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (line) {
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          const id = typeof msg["id"] === "number" ? msg["id"] : null;
          if (id !== null) {
            const entry = pending.get(id);
            if (entry) {
              pending.delete(id);
              clearTimeout(entry.timer);
              entry.resolve(msg);
            }
          }
        } catch {
          // Ignore non-JSON diagnostic lines if any
        }
      }
      nlIdx = buffer.indexOf("\n");
    }
  };

  const failAndClose = (err: Error): void => {
    if (closed) return;
    closed = true;
    cleanupListeners();
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  const onStdoutEnd = (): void => {
    failAndClose(new Error("MCP stdio stdout closed (EOF)."));
  };

  const onStdoutClose = (): void => {
    failAndClose(new Error("MCP stdio stdout closed."));
  };

  const onStdoutError = (err: unknown): void => {
    failAndClose(err instanceof Error ? err : new Error(String(err)));
  };

  const onStdinError = (err: unknown): void => {
    failAndClose(err instanceof Error ? err : new Error(String(err)));
  };

  const cleanupListeners = (): void => {
    stdout.off("data", onData);
    stdout.off("end", onStdoutEnd);
    stdout.off("close", onStdoutClose);
    stdout.off("error", onStdoutError);
    stdin.off("error", onStdinError);
  };

  stdout.on("data", onData);
  stdout.on("end", onStdoutEnd);
  stdout.on("close", onStdoutClose);
  stdout.on("error", onStdoutError);
  stdin.on("error", onStdinError);

  const rpc = (
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    if (closed) {
      return Promise.reject(new Error("MCP stdio driver is closed."));
    }
    const id = nextId;
    nextId += 1;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP stdio RPC "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        stdin.write(`${payload}\n`);
      } catch (err) {
        if (pending.has(id)) {
          pending.delete(id);
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  };

  const notify = (method: string, params?: Record<string, unknown>): void => {
    if (closed) return;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
    stdin.write(`${payload}\n`);
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    cleanupListeners();
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("MCP stdio driver closed."));
    }
    pending.clear();
  };

  return { rpc, notify, close };
}

function runOpenssl(args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("openssl", [...args], { timeout: 15_000 }, (error, _stdout, stderr) => {
      if (!error) {
        resolve();
        return;
      }
      reject(
        new Error(
          `openssl ${args[0] ?? ""} failed: ${stderr.trim() || error.message}`,
        ),
      );
    });
  });
}

export async function generateMtlsFixtures(workDir: string): Promise<MtlsTestFixtures> {
  await mkdir(workDir, { recursive: true, mode: 0o700 });

  const caKeyPath = join(workDir, "ca.key.pem");
  const caCertPath = join(workDir, "ca.cert.pem");
  const serverKeyPath = join(workDir, "server.key.pem");
  const serverCsrPath = join(workDir, "server.csr.pem");
  const serverExtPath = join(workDir, "server.ext");
  const serverCertPath = join(workDir, "server.cert.pem");
  const clientKeyPath = join(workDir, "client.key.pem");
  const clientCsrPath = join(workDir, "client.csr.pem");
  const clientExtPath = join(workDir, "client.ext");
  const clientCertPath = join(workDir, "client.cert.pem");
  const untrustedKeyPath = join(workDir, "untrusted.key.pem");
  const untrustedCertPath = join(workDir, "untrusted.cert.pem");
  const srlPath = join(workDir, "ca.cert.srl");

  try {
    // 1. Ephemeral CA
    await runOpenssl([
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      caKeyPath,
      "-out",
      caCertPath,
      "-days",
      "7",
      "-subj",
      "/CN=Astra-E2E-Test-CA",
      "-addext",
      "basicConstraints=critical,CA:TRUE,pathlen:0",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
    ]);

    // 2. Server cert signed by CA
    await writeFile(
      serverExtPath,
      [
        "basicConstraints=CA:FALSE",
        "keyUsage=critical,digitalSignature,keyEncipherment",
        "extendedKeyUsage=serverAuth",
        "subjectAltName=IP:127.0.0.1,IP:::1,DNS:localhost",
      ].join("\n"),
      "utf8",
    );
    await runOpenssl([
      "req",
      "-new",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      serverKeyPath,
      "-out",
      serverCsrPath,
      "-subj",
      "/CN=localhost",
    ]);
    await runOpenssl([
      "x509",
      "-req",
      "-in",
      serverCsrPath,
      "-CA",
      caCertPath,
      "-CAkey",
      caKeyPath,
      "-CAcreateserial",
      "-out",
      serverCertPath,
      "-days",
      "7",
      "-extfile",
      serverExtPath,
    ]);

    // 3. Client cert signed by CA
    await writeFile(
      clientExtPath,
      [
        "basicConstraints=CA:FALSE",
        "keyUsage=critical,digitalSignature",
        "extendedKeyUsage=clientAuth",
      ].join("\n"),
      "utf8",
    );
    await runOpenssl([
      "req",
      "-new",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      clientKeyPath,
      "-out",
      clientCsrPath,
      "-subj",
      "/CN=astra-e2e-client",
    ]);
    await runOpenssl([
      "x509",
      "-req",
      "-in",
      clientCsrPath,
      "-CA",
      caCertPath,
      "-CAkey",
      caKeyPath,
      "-CAcreateserial",
      "-out",
      clientCertPath,
      "-days",
      "7",
      "-extfile",
      clientExtPath,
    ]);

    // 4. Untrusted self-signed cert
    await runOpenssl([
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      untrustedKeyPath,
      "-out",
      untrustedCertPath,
      "-days",
      "7",
      "-subj",
      "/CN=untrusted-peer",
    ]);

    await Promise.all([
      chmod(caKeyPath, 0o600),
      chmod(serverKeyPath, 0o600),
      chmod(clientKeyPath, 0o600),
      chmod(untrustedKeyPath, 0o600),
    ]);

    const [
      caCertPem,
      caKeyPem,
      serverCertPem,
      serverKeyPem,
      clientCertPem,
      clientKeyPem,
      untrustedCertPem,
      untrustedKeyPem,
    ] = await Promise.all([
      readFile(caCertPath, "utf8"),
      readFile(caKeyPath, "utf8"),
      readFile(serverCertPath, "utf8"),
      readFile(serverKeyPath, "utf8"),
      readFile(clientCertPath, "utf8"),
      readFile(clientKeyPath, "utf8"),
      readFile(untrustedCertPath, "utf8"),
      readFile(untrustedKeyPath, "utf8"),
    ]);

    const serverDer = new X509Certificate(serverCertPem).raw;
    const serverCertSha256 = createHash("sha256").update(serverDer).digest("hex").toLowerCase();

    return {
      caCertPem,
      caKeyPem,
      serverCertPem,
      serverKeyPem,
      serverCertSha256,
      clientCertPem,
      clientKeyPem,
      untrustedCertPem,
      untrustedKeyPem,
    };
  } finally {
    await Promise.all([
      rm(serverCsrPath, { force: true }).catch(() => undefined),
      rm(serverExtPath, { force: true }).catch(() => undefined),
      rm(clientCsrPath, { force: true }).catch(() => undefined),
      rm(clientExtPath, { force: true }).catch(() => undefined),
      rm(srlPath, { force: true }).catch(() => undefined),
    ]);
  }
}

export function createWyomingTcpDriver(host: string, port: number): WyomingDriver {
  let socket: Socket | null = null;
  let closed = false;
  let rawBuffer = Buffer.alloc(0);

  let stage: "header" | "data" | "payload" = "header";
  let pendingHeader: Record<string, unknown> | null = null;
  let pendingDataLen = 0;
  let pendingPayloadLen = 0;
  let pendingDataObj: Record<string, unknown> | undefined;
  let pendingError: Error | null = null;

  const frameQueue: WyomingWireFrame[] = [];
  const frameWaiters: {
    resolve: (frame: WyomingWireFrame) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }[] = [];
  const closeWaiters: {
    resolve: (closedCleanly: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  }[] = [];

  const emitFrame = (frame: WyomingWireFrame): void => {
    const waiter = frameWaiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
      return;
    }
    frameQueue.push(frame);
  };

  const failWaiters = (err: Error): void => {
    while (frameWaiters.length > 0) {
      const waiter = frameWaiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
    }
  };

  const resolveCloseWaiters = (): void => {
    while (closeWaiters.length > 0) {
      const w = closeWaiters.shift();
      if (w) {
        clearTimeout(w.timer);
        w.resolve(true);
      }
    }
  };

  const drainFrames = (): void => {
    if (pendingError) return;
    for (;;) {
      if (stage === "header") {
        const nlIdx = rawBuffer.indexOf(0x0a);
        if (nlIdx === -1) return;
        const headerStr = rawBuffer.subarray(0, nlIdx).toString("utf8").trim();
        rawBuffer = rawBuffer.subarray(nlIdx + 1);
        if (!headerStr) continue;

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(headerStr) as Record<string, unknown>;
        } catch (err) {
          const parseErr = err instanceof Error ? err : new Error(String(err));
          pendingError ??= parseErr;
          failWaiters(parseErr);
          return;
        }
        pendingHeader = parsed;
        pendingDataObj =
          typeof parsed["data"] === "object" && parsed["data"] !== null
            ? (parsed["data"] as Record<string, unknown>)
            : undefined;
        pendingDataLen =
          typeof parsed["data_length"] === "number" && parsed["data_length"] > 0
            ? parsed["data_length"]
            : 0;
        pendingPayloadLen =
          typeof parsed["payload_length"] === "number" && parsed["payload_length"] > 0
            ? parsed["payload_length"]
            : 0;

        if (pendingDataLen > 0) {
          stage = "data";
        } else if (pendingPayloadLen > 0) {
          stage = "payload";
        } else {
          emitFrame({
            type: String(parsed["type"] ?? ""),
            ...(typeof parsed["version"] === "string" ? { version: parsed["version"] } : {}),
            ...(pendingDataObj ? { data: pendingDataObj } : {}),
          });
          pendingHeader = null;
          pendingDataObj = undefined;
        }
      } else if (stage === "data") {
        if (rawBuffer.byteLength < pendingDataLen) return;
        const dataBytes = rawBuffer.subarray(0, pendingDataLen);
        rawBuffer = rawBuffer.subarray(pendingDataLen);
        try {
          const parsedData = JSON.parse(dataBytes.toString("utf8")) as Record<string, unknown>;
          pendingDataObj = { ...(pendingDataObj ?? {}), ...parsedData };
        } catch (err) {
          const parseErr = err instanceof Error ? err : new Error(String(err));
          pendingError ??= parseErr;
          failWaiters(parseErr);
          return;
        }
        if (pendingPayloadLen > 0) {
          stage = "payload";
        } else {
          const hdr = pendingHeader ?? {};
          emitFrame({
            type: String(hdr["type"] ?? ""),
            ...(typeof hdr["version"] === "string" ? { version: hdr["version"] } : {}),
            ...(pendingDataObj ? { data: pendingDataObj } : {}),
          });
          stage = "header";
          pendingHeader = null;
          pendingDataObj = undefined;
          pendingDataLen = 0;
        }
      } else if (stage === "payload") {
        if (rawBuffer.byteLength < pendingPayloadLen) return;
        const payload = Buffer.from(rawBuffer.subarray(0, pendingPayloadLen));
        rawBuffer = rawBuffer.subarray(pendingPayloadLen);
        const hdr = pendingHeader ?? {};
        emitFrame({
          type: String(hdr["type"] ?? ""),
          ...(typeof hdr["version"] === "string" ? { version: hdr["version"] } : {}),
          ...(pendingDataObj ? { data: pendingDataObj } : {}),
          payload,
        });
        stage = "header";
        pendingHeader = null;
        pendingDataObj = undefined;
        pendingDataLen = 0;
        pendingPayloadLen = 0;
      }
    }
  };

  const resetParserAndQueues = (): void => {
    rawBuffer = Buffer.alloc(0);
    stage = "header";
    pendingHeader = null;
    pendingDataLen = 0;
    pendingPayloadLen = 0;
    pendingDataObj = undefined;
    pendingError = null;
    frameQueue.length = 0;
    failWaiters(new Error("Wyoming TCP driver reconnecting."));
    while (closeWaiters.length > 0) {
      const w = closeWaiters.shift();
      if (w) {
        clearTimeout(w.timer);
        w.resolve(false);
      }
    }
  };

  const connect = (timeoutMs = 5_000): Promise<void> => {
    if (socket && !closed && !pendingError) return Promise.resolve();
    if (socket) {
      socket.removeAllListeners();
      socket.destroy();
      socket = null;
    }
    resetParserAndQueues();
    closed = false;
    return new Promise<void>((resolveConn, rejectConn) => {
      const conn = createConnection({ host, port });
      socket = conn;
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (socket === conn) {
          closed = true;
          socket = null;
        }
        conn.destroy();
        rejectConn(new Error(`Wyoming TCP connect timed out (${host}:${port}).`));
      }, timeoutMs);
      timer.unref();

      conn.once("connect", () => {
        if (settled || socket !== conn) return;
        settled = true;
        clearTimeout(timer);
        resolveConn();
      });

      conn.on("data", (chunk: Buffer) => {
        if (socket !== conn) return;
        rawBuffer = Buffer.concat([rawBuffer, chunk]);
        drainFrames();
      });

      conn.once("close", () => {
        if (socket !== conn) return;
        closed = true;
        socket = null;
        resolveCloseWaiters();
        failWaiters(new Error("Wyoming TCP socket closed."));
      });

      conn.once("error", (err) => {
        if (socket !== conn) return;
        const wrapped = err instanceof Error ? err : new Error(String(err));
        if (!settled) {
          settled = true;
          closed = true;
          socket = null;
          clearTimeout(timer);
          rejectConn(wrapped);
        } else {
          pendingError ??= wrapped;
          failWaiters(wrapped);
        }
      });
    });
  };

  const sendFrame = (
    frame: WyomingWireFrame,
    extraHeaderFields?: Readonly<Record<string, unknown>>,
  ): void => {
    if (!socket || closed) {
      throw new Error("Wyoming TCP socket is not connected.");
    }
    const header: Record<string, unknown> = {
      type: frame.type,
      ...(frame.version !== undefined ? { version: frame.version } : {}),
      ...(frame.data !== undefined ? { data: frame.data } : {}),
      ...(frame.payload !== undefined ? { payload_length: frame.payload.byteLength } : {}),
      ...(extraHeaderFields ?? {}),
    };
    const headerBuf = Buffer.from(`${JSON.stringify(header)}\n`, "utf8");
    if (frame.payload && frame.payload.byteLength > 0) {
      socket.write(Buffer.concat([headerBuf, frame.payload]));
    } else {
      socket.write(headerBuf);
    }
  };

  const sendRawLine = (rawLine: string, trailingBytes?: Buffer): void => {
    if (!socket || closed) {
      throw new Error("Wyoming TCP socket is not connected.");
    }
    const lineWithNl = rawLine.endsWith("\n") ? rawLine : `${rawLine}\n`;
    const lineBuf = Buffer.from(lineWithNl, "utf8");
    if (trailingBytes && trailingBytes.byteLength > 0) {
      socket.write(Buffer.concat([lineBuf, trailingBytes]));
    } else {
      socket.write(lineBuf);
    }
  };

  const nextFrame = (timeoutMs = 5_000): Promise<WyomingWireFrame> => {
    const queued = frameQueue.shift();
    if (queued) return Promise.resolve(queued);
    if (pendingError) {
      return Promise.reject(pendingError);
    }
    if (closed) {
      return Promise.reject(new Error("Wyoming TCP socket is closed."));
    }
    return new Promise<WyomingWireFrame>((resolveFrame, rejectFrame) => {
      const timer = setTimeout(() => {
        const idx = frameWaiters.findIndex((w) => w.resolve === resolveFrame);
        if (idx !== -1) frameWaiters.splice(idx, 1);
        rejectFrame(new Error(`Timed out after ${timeoutMs}ms waiting for Wyoming frame.`));
      }, timeoutMs);
      timer.unref();
      frameWaiters.push({ resolve: resolveFrame, reject: rejectFrame, timer });
    });
  };

  const waitForClose = (timeoutMs = 3_000): Promise<boolean> => {
    if (closed) return Promise.resolve(true);
    return new Promise<boolean>((resolveWait) => {
      const timer = setTimeout(() => {
        const idx = closeWaiters.findIndex((w) => w.resolve === resolveWait);
        if (idx !== -1) closeWaiters.splice(idx, 1);
        resolveWait(false);
      }, timeoutMs);
      timer.unref();
      closeWaiters.push({ resolve: resolveWait, timer });
    });
  };

  const close = (): Promise<void> => {
    if (!socket) {
      closed = true;
      pendingError = null;
      return Promise.resolve();
    }
    const conn = socket;
    socket = null;
    closed = true;
    pendingError = null;
    conn.destroy();
    resolveCloseWaiters();
    failWaiters(new Error("Wyoming TCP driver closed."));
    return Promise.resolve();
  };

  return {
    connect,
    sendFrame,
    sendRawLine,
    nextFrame,
    waitForClose,
    close,
  };
}
