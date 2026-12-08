import { createHash, timingSafeEqual } from "node:crypto";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import type { TLSSocket } from "node:tls";
import { probeTargetModule } from "./contractProbe.ts";
import type { E2eSandbox } from "./sandbox.ts";

export interface HttpRequestOptions {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly bearerToken?: string;
  readonly sessionToken?: string;
  readonly timeoutMs?: number;
  readonly expectedServerCertSha256?: string;
  readonly clientCert?: string | Buffer;
  readonly clientKey?: string | Buffer;
}

export interface HttpResponse<T = unknown> {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly text: string;
  readonly serverCertSha256?: string;
  json(): T;
}

export interface SseEvent {
  readonly event?: string;
  readonly id?: string;
  readonly data: string;
  json<T = unknown>(): T;
}

export interface SseStreamHandle {
  events(): readonly SseEvent[];
  waitForEvent(predicate: (ev: SseEvent) => boolean, timeoutMs?: number): Promise<SseEvent>;
  close(): Promise<void>;
}

export interface StationPairedDevice {
  readonly id: string;
  readonly name: string;
  readonly pairedAt: string;
  readonly lastSeen: string;
}

export interface StationInstanceLike {
  readonly running: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  addresses(): string[];
  fingerprint(): string | null;
  beginPairing(): { code: string; expiresAt: number };
  setAccount(username: string, password: string): Promise<void>;
  devices(): StationPairedDevice[];
  broadcast(event: Record<string, unknown>): void;
}

export interface StationStartOverrides {
  readonly dir?: string;
  readonly port?: number;
  readonly passwordCost?: number;
  readonly mdns?: boolean;
  readonly localAddresses?: () => string[];
  readonly onSay?: (text: string, device: StationPairedDevice) => boolean;
  readonly onStop?: (device: StationPairedDevice) => void;
  readonly makeCertificate?: (dir: string, addresses: string[]) => Promise<void>;
}

export interface TestStationHandle {
  readonly station: StationInstanceLike;
  readonly port: number;
  readonly baseUrl: string;
  readonly certSha256: string | null;
  readonly saidMessages: readonly { text: string; device: StationPairedDevice }[];
  readonly stopCalls: readonly StationPairedDevice[];
  stop(): Promise<void>;
}

export interface StationAuthSession {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly token: string;
  readonly session: string;
  readonly unlock: boolean;
}

interface StationModuleLike extends Record<string, unknown> {
  Station: new (deps: Record<string, unknown>) => StationInstanceLike;
}

function normalizeSha256Hex(value: string): string {
  return value.replaceAll(":", "").trim().toLowerCase();
}

function certDerSha256Hex(raw: Buffer): string {
  return createHash("sha256").update(raw).digest("hex").toLowerCase();
}

function verifyPinnedCert(tlsSocket: TLSSocket, expectedHex: string): string {
  const peer = tlsSocket.getPeerCertificate(false);
  if (!peer || !Buffer.isBuffer(peer.raw) || peer.raw.byteLength === 0) {
    throw new Error("TLS peer did not present an X.509 certificate for SHA-256 pinning.");
  }
  const actualHex = certDerSha256Hex(peer.raw);
  const expectedNorm = normalizeSha256Hex(expectedHex);
  const actualBuf = Buffer.from(actualHex, "utf8");
  const expectedBuf = Buffer.from(expectedNorm, "utf8");
  if (actualBuf.byteLength !== expectedBuf.byteLength || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new Error(`TLS certificate pin mismatch: expected ${expectedNorm}, got ${actualHex}.`);
  }
  return actualHex;
}

function buildHeaders(
  url: URL,
  options: HttpRequestOptions,
  bodyBuffer: Buffer | null,
): Record<string, string> {
  const headers: Record<string, string> = {
    Host: url.host,
    ...(options.headers ?? {}),
  };
  if (options.bearerToken !== undefined && headers["Authorization"] === undefined) {
    headers["Authorization"] = `Bearer ${options.bearerToken}`;
  }
  if (options.sessionToken !== undefined && headers["X-Session"] === undefined) {
    headers["X-Session"] = options.sessionToken;
  }
  if (bodyBuffer !== null) {
    if (headers["Content-Type"] === undefined && headers["content-type"] === undefined) {
      headers["Content-Type"] = "application/json";
    }
    headers["Content-Length"] = String(bodyBuffer.byteLength);
  }
  return headers;
}

function serializeBody(body: unknown): Buffer | null {
  if (body === undefined) return null;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  return Buffer.from(JSON.stringify(body), "utf8");
}

export async function requestHttpJson<T = unknown>(
  urlInput: string,
  options: HttpRequestOptions = {},
): Promise<HttpResponse<T>> {
  const url = new URL(urlInput);
  const method = options.method ?? "GET";
  const bodyBuffer = serializeBody(options.body);
  const headers = buildHeaders(url, options, bodyBuffer);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const isHttps = url.protocol === "https:";

  return new Promise<HttpResponse<T>>((resolvePromise, rejectPromise) => {
    let settled = false;
    let serverCertSha256: string | undefined;

    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    };

    const req = isHttps
      ? httpsRequest({
          hostname: url.hostname,
          port: url.port ? Number(url.port) : 443,
          path: `${url.pathname}${url.search}`,
          method,
          headers,
          agent: false,
          rejectUnauthorized: false,
          ...(options.clientCert !== undefined ? { cert: options.clientCert } : {}),
          ...(options.clientKey !== undefined ? { key: options.clientKey } : {}),
          timeout: timeoutMs,
        })
      : httpRequest({
          hostname: url.hostname,
          port: url.port ? Number(url.port) : 80,
          path: `${url.pathname}${url.search}`,
          method,
          headers,
          agent: false,
          timeout: timeoutMs,
        });

    const sendBodyAndEnd = (): void => {
      if (bodyBuffer !== null) {
        req.write(bodyBuffer);
      }
      req.end();
    };

    if (isHttps) {
      req.on("socket", (socket) => {
        const tlsSocket = socket as TLSSocket;
        tlsSocket.once("secureConnect", () => {
          try {
            const peer = tlsSocket.getPeerCertificate(false);
            if (peer && Buffer.isBuffer(peer.raw) && peer.raw.byteLength > 0) {
              serverCertSha256 = certDerSha256Hex(peer.raw);
            }
            if (options.expectedServerCertSha256 !== undefined) {
              serverCertSha256 = verifyPinnedCert(tlsSocket, options.expectedServerCertSha256);
              sendBodyAndEnd();
            }
          } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error));
            req.destroy(err);
            finishErr(err);
          }
        });
      });
    }

    req.on("timeout", () => {
      req.destroy(new Error(`HTTP ${method} ${urlInput} timed out after ${timeoutMs}ms.`));
    });

    req.on("error", (error) => {
      finishErr(error instanceof Error ? error : new Error(String(error)));
    });

    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        if (settled) return;
        settled = true;
        const text = Buffer.concat(chunks).toString("utf8");
        resolvePromise({
          status: res.statusCode ?? 0,
          headers: res.headers,
          text,
          serverCertSha256,
          json(): T {
            return JSON.parse(text) as T;
          },
        });
      });
      res.on("error", (error) => {
        finishErr(error instanceof Error ? error : new Error(String(error)));
      });
    });

    if (!isHttps || options.expectedServerCertSha256 === undefined) {
      sendBodyAndEnd();
    }
  });
}

export function requestLocalApi<T = unknown>(
  baseUrl: string,
  path: string,
  options: HttpRequestOptions = {},
): Promise<HttpResponse<T>> {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return requestHttpJson<T>(`${normalizedBase}${normalizedPath}`, options);
}

export function requestStation<T = unknown>(
  port: number,
  path: string,
  options: HttpRequestOptions = {},
): Promise<HttpResponse<T>> {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return requestHttpJson<T>(`https://127.0.0.1:${port}${normalizedPath}`, {
    ...options,
    headers: {
      Host: `127.0.0.1:${port}`,
      ...(options.headers ?? {}),
    },
  });
}

function parseSseBlock(rawBlock: string): SseEvent | null {
  const lines = rawBlock.split("\n");
  let eventName: string | undefined;
  let id: string | undefined;
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") eventName = value;
    else if (field === "id") id = value;
    else if (field === "data") dataLines.push(value);
  }

  if (dataLines.length === 0 && eventName === undefined && id === undefined) {
    return null;
  }

  const data = dataLines.join("\n");
  return {
    ...(eventName !== undefined ? { event: eventName } : {}),
    ...(id !== undefined ? { id } : {}),
    data,
    json<T = unknown>(): T {
      return JSON.parse(data) as T;
    },
  };
}

export async function openSseStream(
  sandbox: E2eSandbox,
  urlInput: string,
  options: Omit<HttpRequestOptions, "method" | "body"> = {},
): Promise<SseStreamHandle> {
  const url = new URL(urlInput);
  const headers: Record<string, string> = {
    Host: url.host,
    Accept: "text/event-stream",
    "Cache-Control": "no-cache",
    ...(options.headers ?? {}),
  };
  if (options.bearerToken !== undefined && headers["Authorization"] === undefined) {
    headers["Authorization"] = `Bearer ${options.bearerToken}`;
  }
  if (options.sessionToken !== undefined && headers["X-Session"] === undefined) {
    headers["X-Session"] = options.sessionToken;
  }

  const isHttps = url.protocol === "https:";
  const timeoutMs = options.timeoutMs ?? 10_000;

  const received: SseEvent[] = [];
  const waiters: {
    predicate: (ev: SseEvent) => boolean;
    resolve: (ev: SseEvent) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }[] = [];

  let closed = false;
  let activeRes: (NodeJS.ReadableStream & { destroy?: () => void }) | null = null;

  const req = isHttps
    ? httpsRequest({
        hostname: url.hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers,
        agent: false,
        rejectUnauthorized: false,
      })
    : httpRequest({
        hostname: url.hostname,
        port: url.port ? Number(url.port) : 80,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers,
        agent: false,
      });

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    while (waiters.length > 0) {
      const waiter = waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("SSE stream closed before matching event arrived."));
      }
    }
    req.destroy();
    activeRes?.destroy?.();
  };

  sandbox.onDispose(close);

  const pushEvent = (ev: SseEvent): void => {
    received.push(ev);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i];
      if (!waiter) continue;
      if (waiter.predicate(ev)) {
        waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(ev);
      }
    }
  };

  await new Promise<void>((resolveOpen, rejectOpen) => {
    let opened = false;
    const openTimer = setTimeout(() => {
      if (opened) return;
      opened = true;
      req.destroy();
      rejectOpen(new Error(`Timed out opening SSE stream ${urlInput} after ${timeoutMs}ms.`));
    }, timeoutMs);

    if (isHttps && options.expectedServerCertSha256 !== undefined) {
      req.on("socket", (socket) => {
        const tlsSocket = socket as TLSSocket;
        tlsSocket.once("secureConnect", () => {
          try {
            verifyPinnedCert(tlsSocket, options.expectedServerCertSha256 ?? "");
            req.end();
          } catch (error) {
            clearTimeout(openTimer);
            const err = error instanceof Error ? error : new Error(String(error));
            req.destroy(err);
            if (!opened) {
              opened = true;
              rejectOpen(err);
            }
          }
        });
      });
    }

    req.on("error", (error) => {
      clearTimeout(openTimer);
      const err = error instanceof Error ? error : new Error(String(error));
      if (!opened) {
        opened = true;
        rejectOpen(err);
      }
    });

    req.on("response", (res) => {
      clearTimeout(openTimer);
      activeRes = res;
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const errText = Buffer.concat(chunks).toString("utf8");
          if (!opened) {
            opened = true;
            rejectOpen(
              new Error(`SSE stream ${urlInput} failed with status ${status}: ${errText}`),
            );
          }
        });
        return;
      }

      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let pendingCr = false;

      const appendChunkText = (text: string, flush: boolean): void => {
        if (!text && !(flush && pendingCr)) return;
        let combined = pendingCr ? `\r${text}` : text;
        pendingCr = false;
        if (!flush && combined.endsWith("\r")) {
          pendingCr = true;
          combined = combined.slice(0, -1);
        }
        if (combined.length > 0) {
          buffer += combined.replace(/\r\n|\r/g, "\n");
        }
      };

      const drainFrames = (): void => {
        let idx = buffer.indexOf("\n\n");
        while (idx !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const ev = parseSseBlock(block);
          if (ev) pushEvent(ev);
          idx = buffer.indexOf("\n\n");
        }
      };

      res.on("data", (chunk: Buffer) => {
        appendChunkText(decoder.decode(chunk, { stream: true }), false);
        drainFrames();
      });

      res.on("end", () => {
        appendChunkText(decoder.decode(), true);
        drainFrames();
        if (buffer.trim().length > 0) {
          const ev = parseSseBlock(buffer);
          if (ev) pushEvent(ev);
          buffer = "";
        }
      });

      if (!opened) {
        opened = true;
        resolveOpen();
      }
    });

    if (!isHttps || options.expectedServerCertSha256 === undefined) {
      req.end();
    }
  });

  return {
    events(): readonly SseEvent[] {
      return [...received];
    },
    waitForEvent(predicate: (ev: SseEvent) => boolean, waitTimeoutMs = 5_000): Promise<SseEvent> {
      const existing = received.find(predicate);
      if (existing) return Promise.resolve(existing);
      if (closed) {
        return Promise.reject(new Error("SSE stream is already closed."));
      }
      return new Promise<SseEvent>((resolveWait, rejectWait) => {
        const entry = {
          predicate,
          resolve: resolveWait,
          reject: rejectWait,
          timer: setTimeout(() => {
            const idx = waiters.indexOf(entry);
            if (idx !== -1) waiters.splice(idx, 1);
            rejectWait(
              new Error(`Timed out after ${waitTimeoutMs}ms waiting for matching SSE event.`),
            );
          }, waitTimeoutMs),
        };
        waiters.push(entry);
      });
    },
    close,
  };
}

export async function startTestStation(
  sandbox: E2eSandbox,
  overrides: StationStartOverrides = {},
): Promise<TestStationHandle> {
  const mod = await probeTargetModule<StationModuleLike>("src/core/station.ts", "Station", [
    "Station",
  ]);
  const saidMessages: { text: string; device: StationPairedDevice }[] = [];
  const stopCalls: StationPairedDevice[] = [];

  const station = new mod.Station({
    dir: overrides.dir ?? sandbox.stationDir,
    port: overrides.port ?? 0,
    mdns: overrides.mdns ?? false,
    passwordCost: overrides.passwordCost ?? 1 << 14,
    localAddresses: overrides.localAddresses ?? (() => ["127.0.0.1"]),
    onSay:
      overrides.onSay ??
      ((text: string, device: StationPairedDevice): boolean => {
        saidMessages.push({ text, device });
        return true;
      }),
    onStop:
      overrides.onStop ??
      ((device: StationPairedDevice): void => {
        stopCalls.push(device);
      }),
    ...(overrides.makeCertificate ? { makeCertificate: overrides.makeCertificate } : {}),
  });

  sandbox.onDispose(async () => {
    if (station.running) {
      await station.stop();
    }
  });

  await station.start();
  const baseUrl = station.addresses()[0] ?? "";
  const port = Number(new URL(baseUrl).port);
  const rawFp = station.fingerprint();
  const certSha256 = rawFp ? normalizeSha256Hex(rawFp) : null;

  return {
    station,
    port,
    baseUrl,
    certSha256,
    saidMessages,
    stopCalls,
    stop: async () => {
      if (station.running) {
        await station.stop();
      }
    },
  };
}

export async function pairAndSignInStation(
  handle: TestStationHandle,
  options: {
    readonly deviceName?: string;
    readonly username?: string;
    readonly password?: string;
  } = {},
): Promise<StationAuthSession> {
  const deviceName = options.deviceName ?? "E2E Phone";
  const username = options.username ?? "captain";
  const password = options.password ?? "correct-horse-battery-staple";

  const { code } = handle.station.beginPairing();
  const pairRes = await requestStation<{ token: string; device: StationPairedDevice }>(
    handle.port,
    "/pair",
    {
      method: "POST",
      body: { code, name: deviceName },
      expectedServerCertSha256: handle.certSha256 ?? undefined,
    },
  );
  if (pairRes.status !== 200) {
    throw new Error(`Station /pair failed with ${pairRes.status}: ${pairRes.text}`);
  }
  const paired = pairRes.json();

  await handle.station.setAccount(username, password);
  const signInRes = await requestStation<{ session: string; unlock: boolean }>(
    handle.port,
    "/sign-in",
    {
      method: "POST",
      bearerToken: paired.token,
      body: { username, password },
      expectedServerCertSha256: handle.certSha256 ?? undefined,
    },
  );
  if (signInRes.status !== 200) {
    throw new Error(`Station /sign-in failed with ${signInRes.status}: ${signInRes.text}`);
  }
  const signedIn = signInRes.json();

  return {
    deviceId: paired.device.id,
    deviceName: paired.device.name,
    token: paired.token,
    session: signedIn.session,
    unlock: signedIn.unlock,
  };
}
