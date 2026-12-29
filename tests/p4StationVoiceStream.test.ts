import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HouseholdIsolationManager, OWNER_ONLY_TOOLS } from "../src/core/household.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import {
  COMPANION_CAPABILITIES,
  COMPANION_PROTOCOL_VERSION,
  isRemoteVoiceToolAllowed,
  MAX_VOICE_WS_FRAME_BYTES,
  MIN_COMPANION_PROTOCOL_VERSION,
  Station,
  type DeviceRevokedEvent,
  type VoiceStreamTurnContext,
} from "../src/core/station.ts";
import {
  computeWebSocketAccept,
  decodeVoiceAudioFrame,
  encodeVoiceAudioFrame,
  encodeWsCloseFrame,
  encodeWsFrame,
  MAX_VOICE_TURN_FRAMES,
  VOICE_WS_CLOSE_REPLACED,
  VOICE_WS_CLOSE_TOO_BIG,
  VOICE_WS_PROTOCOL,
  VOICE_WS_TICKET_PREFIX,
  WsFrameDecoder,
} from "../src/core/stationVoiceStream.ts";
import { trustedOn, trustStation } from "./helpers/stationTrust.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

function certPinHex(certPem: string): string {
  return createHash("sha256").update(new X509Certificate(certPem).raw).digest("hex");
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function httpsCall(
  port: number,
  method: string,
  path: string,
  opts: {
    token?: string;
    session?: string;
    body?: unknown;
    headers?: Record<string, string>;
    cert?: string;
    key?: string;
  } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string; json: Record<string, unknown> }> {
  const bodyStr = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        ...trustedOn(port),
        agent: false,
        ...(opts.cert ? { cert: opts.cert } : {}),
        ...(opts.key ? { key: opts.key } : {}),
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(bodyStr
            ? {
                "Content-Type": "application/json",
                "Content-Length": String(Buffer.byteLength(bodyStr)),
              }
            : {}),
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
          ...(opts.session ? { "X-Session": opts.session } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // non-JSON response
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    req.end(bodyStr);
  });
}

interface TestWsMessage {
  opcode: number;
  payload: Buffer;
  json?: Record<string, unknown>;
}

interface TestWssClient {
  socket: TLSSocket;
  headers: Record<string, string>;
  sendJson(body: Record<string, unknown>): void;
  sendBinary(payload: Buffer): void;
  sendRawFrame(frame: Buffer): void;
  nextMessage(timeoutMs?: number): Promise<TestWsMessage>;
  waitForClose(timeoutMs?: number): Promise<{ code: number | null; reason: string; closedAtMs: number }>;
  close(code?: number, reason?: string): void;
}

type WssUpgradeResult =
  | { upgraded: true; client: TestWssClient }
  | { upgraded: false; status: number; headers: Record<string, string>; body: string; json: Record<string, unknown> };

function openTestWss(opts: {
  port: number;
  expectedPinHex?: string;
  path?: string;
  token?: string;
  session?: string;
  protocols?: string[];
  extraHeaders?: Record<string, string>;
  cert?: string;
  key?: string;
}): Promise<WssUpgradeResult> {
  return new Promise((resolve, reject) => {
    const wsKey = randomBytes(16).toString("base64");
    const socket = tlsConnect({
      host: "127.0.0.1",
      port: opts.port,
      ...trustedOn(opts.port),
      ...(opts.cert ? { cert: opts.cert } : {}),
      ...(opts.key ? { key: opts.key } : {}),
    });

    let settled = false;
    let headerBuf = Buffer.alloc(0);
    let upgraded = false;
    const decoder = new WsFrameDecoder({ maxFrameBytes: 1024 * 1024, requireMasked: false });
    const inbox: TestWsMessage[] = [];
    const waiters: Array<(msg: TestWsMessage) => void> = [];
    let closeCode: number | null = null;
    let closeReason = "";
    let closedAtMs = 0;
    let isClosed = false;
    const closeWaiters: Array<(res: { code: number | null; reason: string; closedAtMs: number }) => void> = [];

    const finishClose = (): void => {
      if (isClosed) return;
      isClosed = true;
      closedAtMs = performance.now();
      for (const w of closeWaiters.splice(0)) {
        w({ code: closeCode, reason: closeReason, closedAtMs });
      }
    };

    const pushMessage = (msg: TestWsMessage): void => {
      if (msg.opcode === 0x8) {
        if (msg.payload.length >= 2) {
          closeCode = msg.payload.readUInt16BE(0);
          closeReason = msg.payload.subarray(2).toString("utf8");
        }
        return;
      }
      if (msg.opcode === 0x9) {
        // Respond to server Ping with masked Pong.
        if (!socket.destroyed) socket.write(encodeWsFrame(0xa, msg.payload, { mask: true }));
        return;
      }
      if (msg.opcode === 0x1) {
        try {
          msg.json = JSON.parse(msg.payload.toString("utf8")) as Record<string, unknown>;
        } catch {
          // plain text
        }
      }
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else inbox.push(msg);
    };

    socket.once("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      } else {
        finishClose();
      }
    });

    socket.once("close", () => {
      finishClose();
    });

    socket.once("secureConnect", () => {
      if (opts.expectedPinHex) {
        const der = socket.getPeerCertificate(false).raw;
        const actual = createHash("sha256").update(der).digest("hex");
        if (actual !== opts.expectedPinHex) {
          socket.destroy();
          settled = true;
          reject(new Error(`TLS pin mismatch: expected ${opts.expectedPinHex}, got ${actual}`));
          return;
        }
      }
      const reqHeaders: string[] = [
        `GET ${opts.path ?? "/api/voice/stream"} HTTP/1.1`,
        `Host: 127.0.0.1:${opts.port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
      ];
      if (opts.token) reqHeaders.push(`Authorization: Bearer ${opts.token}`);
      if (opts.session) reqHeaders.push(`X-Session: ${opts.session}`);
      if (opts.protocols && opts.protocols.length > 0) {
        reqHeaders.push(`Sec-WebSocket-Protocol: ${opts.protocols.join(", ")}`);
      }
      for (const [k, v] of Object.entries(opts.extraHeaders ?? {})) {
        reqHeaders.push(`${k}: ${v}`);
      }
      reqHeaders.push("", "");
      socket.write(reqHeaders.join("\r\n"));
    });

    socket.on("data", (chunk: Buffer) => {
      if (upgraded) {
        const { messages } = decoder.push(chunk);
        for (const msg of messages) pushMessage(msg);
        return;
      }
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const sepIdx = headerBuf.indexOf("\r\n\r\n");
      if (sepIdx === -1) return;

      const headText = headerBuf.subarray(0, sepIdx).toString("latin1");
      const rest = headerBuf.subarray(sepIdx + 4);
      const lines = headText.split("\r\n");
      const statusLine = lines[0] ?? "";
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(statusLine)?.[1] ?? "0");
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(":");
        if (colon > 0) {
          headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
        }
      }

      if (status !== 101) {
        const expectedLen = Number(headers["content-length"] ?? "0");
        const finishReject = (bodyBuf: Buffer): void => {
          if (settled) return;
          settled = true;
          const body = bodyBuf.toString("utf8");
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(body) as Record<string, unknown>;
          } catch {
            // non-JSON
          }
          socket.destroy();
          resolve({ upgraded: false, status, headers, body, json });
        };
        if (rest.length >= expectedLen) {
          finishReject(rest.subarray(0, expectedLen));
        } else {
          let collected = rest;
          const onMore = (more: Buffer): void => {
            collected = Buffer.concat([collected, more]);
            if (collected.length >= expectedLen) {
              socket.off("data", onMore);
              finishReject(collected.subarray(0, expectedLen));
            }
          };
          socket.on("data", onMore);
          socket.once("end", () => finishReject(collected));
        }
        return;
      }

      const expectedAccept = computeWebSocketAccept(wsKey);
      if (headers["sec-websocket-accept"] !== expectedAccept) {
        socket.destroy();
        settled = true;
        reject(new Error("Invalid Sec-WebSocket-Accept from server."));
        return;
      }

      upgraded = true;
      const client: TestWssClient = {
        socket,
        headers,
        sendJson(body) {
          socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(body), "utf8"), { mask: true }));
        },
        sendBinary(payload) {
          socket.write(encodeWsFrame(0x2, payload, { mask: true }));
        },
        sendRawFrame(frame) {
          socket.write(frame);
        },
        nextMessage(timeoutMs = 3_000) {
          const queued = inbox.shift();
          if (queued) return Promise.resolve(queued);
          return new Promise((resMsg, rejMsg) => {
            const timer = setTimeout(() => {
              const idx = waiters.indexOf(onMsg);
              if (idx >= 0) waiters.splice(idx, 1);
              rejMsg(new Error(`Timed out waiting for WebSocket message after ${timeoutMs}ms`));
            }, timeoutMs);
            const onMsg = (msg: TestWsMessage): void => {
              clearTimeout(timer);
              resMsg(msg);
            };
            waiters.push(onMsg);
          });
        },
        waitForClose(timeoutMs = 3_000) {
          if (isClosed) return Promise.resolve({ code: closeCode, reason: closeReason, closedAtMs });
          return new Promise((resClose, rejClose) => {
            const timer = setTimeout(() => {
              const idx = closeWaiters.indexOf(onClose);
              if (idx >= 0) closeWaiters.splice(idx, 1);
              rejClose(new Error(`Timed out waiting for WebSocket close after ${timeoutMs}ms`));
            }, timeoutMs);
            const onClose = (info: { code: number | null; reason: string; closedAtMs: number }): void => {
              clearTimeout(timer);
              resClose(info);
            };
            closeWaiters.push(onClose);
          });
        },
        close(code = 1000, reason = "done") {
          if (!socket.destroyed) {
            socket.write(encodeWsCloseFrame(code, reason, true));
            socket.end();
          }
        },
      };
      cleanups.push(async () => {
        if (!socket.destroyed) socket.destroy();
      });

      settled = true;
      if (rest.length > 0) {
        const { messages } = decoder.push(rest);
        for (const msg of messages) pushMessage(msg);
      }
      resolve({ upgraded: true, client });
    });
  });
}

function openSse(
  port: number,
  path: string,
  token: string,
  session: string,
): Promise<{ closed: Promise<void>; destroy: () => void }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: "127.0.0.1",
        port,
        method: "GET",
        path,
        ...trustedOn(port),
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          Authorization: `Bearer ${token}`,
          "X-Session": session,
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`Expected SSE 200 on ${path}, got ${res.statusCode}`));
          return;
        }
        const closed = new Promise<void>((resClosed) => {
          res.once("close", () => resClosed());
          res.once("end", () => resClosed());
          res.socket.once("close", () => resClosed());
        });
        res.resume();
        const destroy = (): void => {
          req.destroy();
        };
        cleanups.push(async () => destroy());
        resolve({ closed, destroy });
      },
    );
    req.on("error", () => undefined);
    req.end();
  });
}

async function setupStation(opts?: {
  isGameActive?: () => boolean;
  onVoiceStreamTurn?: (turn: VoiceStreamTurnContext) => Promise<void> | void;
  onSay?: () => boolean;
  onDeviceRevoked?: (event: DeviceRevokedEvent) => void | Promise<void>;
  voiceStreamHeartbeatMs?: number;
}) {
  const dir = await makeTempDir("astra-p4-voice-");
  const household = new HouseholdIsolationManager({ enabled: true });
  const station = new Station({
    dir,
    port: 0,
    mdns: false,
    passwordCost: 1 << 14,
    localAddresses: () => ["127.0.0.1"],
    household,
    onSay: opts?.onSay ?? (() => true),
    onStop: () => undefined,
    isGameActive: opts?.isGameActive,
    onVoiceStreamTurn: opts?.onVoiceStreamTurn,
    onDeviceRevoked: opts?.onDeviceRevoked,
    voiceStreamHeartbeatMs: opts?.voiceStreamHeartbeatMs,
  });
  await station.start();
  await trustStation(station);
  cleanups.push(() => station.stop());
  await station.setAccount("captain", "correct horse battery staple");

  const port = Number(new URL(station.addresses()[0] ?? "").port);
  const pinHex = (station.fingerprint() ?? "").replaceAll(":", "").toLowerCase();

  const pairAndSignIn = async (name: string, role: "owner" | "member", userId: string) => {
    const pairRes = await httpsCall(port, "POST", "/pair", {
      body: { code: station.beginPairing().code, name },
    });
    expect(pairRes.status).toBe(200);
    const token = String(pairRes.json["token"]);
    const deviceId = String((pairRes.json["device"] as { id: string }).id);
    await station.setDeviceIdentity(deviceId, { role, userId });
    const signRes = await httpsCall(port, "POST", "/sign-in", {
      token,
      body: { username: "captain", password: "correct horse battery staple" },
    });
    expect(signRes.status).toBe(200);
    const session = String(signRes.json["session"]);
    return { token, session, deviceId };
  };

  return { station, port, pinHex, pairAndSignIn };
}

describe("Phase 4 C-1 & C-2: Station WSS 20ms Opus Voice Stream, AudioWorklet, Protocol Negotiation & <100ms Revoke Everywhere", () => {
  it("streams binary 20ms Opus frames over pinned TLS/mTLS WSS, enforces audioTaint + VOICE_DERIVED_PROFILES, and achieves low loopback RTT", async () => {
    const observedTurns: VoiceStreamTurnContext[] = [];
    const { station, port, pinHex, pairAndSignIn } = await setupStation({
      onVoiceStreamTurn: async (turn) => {
        observedTurns.push(turn);
        // Echo each 20 ms Opus packet back to the client.
        for (const frame of turn.frames) {
          if (turn.signal.aborted) return;
          turn.sendAudioChunk(frame.payload, { codec: "opus", seq: frame.seq });
        }
      },
    });

    const owner = await pairAndSignIn("Owner Pixel 9", "owner", "owner-1");

    // Pin a real client certificate on the owner device to verify live mTLS enforcement on WSS upgrade.
    const clientCert = generateSelfSignedCertPem({ commonName: "Owner Pixel 9" });
    const clientPin = certPinHex(clientCert.certPem);
    await station.setDeviceIdentity(owner.deviceId, { certSha256: clientPin });

    // Spoofed x-client-cert-sha256 header WITHOUT real client cert MUST be rejected 401 BEFORE upgrade!
    const spoofedUpgrade = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: owner.token,
      session: owner.session,
      extraHeaders: { "x-client-cert-sha256": clientPin },
    });
    expect(spoofedUpgrade.upgraded).toBe(false);
    if (!spoofedUpgrade.upgraded) expect(spoofedUpgrade.status).toBe(401);

    // Matching real client cert upgrades cleanly on Station's single TLS port!
    const conn = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: owner.token,
      session: owner.session,
      cert: clientCert.certPem,
      key: clientCert.keyPem,
      protocols: [VOICE_WS_PROTOCOL],
    });
    expect(conn.upgraded).toBe(true);
    if (!conn.upgraded) throw new Error("expected upgraded WSS connection");
    const ws = conn.client;
    expect(ws.headers["sec-websocket-protocol"]).toBe(VOICE_WS_PROTOCOL);

    // Verify WS `hello` exposes protocol negotiation + audioTaint metadata.
    const hello = await ws.nextMessage();
    expect(hello.json).toMatchObject({
      type: "hello",
      device: "Owner Pixel 9",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      minCompanionProtocolVersion: MIN_COMPANION_PROTOCOL_VERSION,
      capabilities: [...COMPANION_CAPABILITIES],
      maxFrameBytes: MAX_VOICE_WS_FRAME_BYTES,
      lane: "default",
      auth: {
        authSource: "remote_voice",
        voiceDerivedProfile: true,
        audioTaint: true,
      },
    });

    // Send start + 3 binary 20ms Opus frames (2-byte seq/codec header + payload) + end, measuring RTT.
    const t0 = performance.now();
    ws.sendJson({ type: "start", turnId: "turn-opus-1", codec: "opus", sampleRate: 48_000, frameMs: 20 });
    const started = await ws.nextMessage();
    expect(started.json).toMatchObject({
      type: "started",
      turnId: "turn-opus-1",
      codec: "opus",
      sampleRate: 48_000,
      frameMs: 20,
      lane: "default",
    });

    const payloads = [
      Buffer.from([0x78, 0x10, 0x20, 0x30, 0x40]),
      Buffer.from([0x78, 0x11, 0x21, 0x31, 0x41]),
      Buffer.from([0x78, 0x12, 0x22, 0x32, 0x42]),
    ];
    payloads.forEach((p, idx) => {
      ws.sendBinary(encodeVoiceAudioFrame("opus", idx, p));
    });
    ws.sendJson({ type: "end", turnId: "turn-opus-1" });

    const echoed: Buffer[] = [];
    for (let i = 0; i < payloads.length; i += 1) {
      const binMsg = await ws.nextMessage();
      expect(binMsg.opcode).toBe(0x2);
      const decoded = decodeVoiceAudioFrame(binMsg.payload, "opus", i);
      expect(decoded.codec).toBe("opus");
      expect(decoded.seq).toBe(i);
      echoed.push(decoded.payload);
    }
    const replyEnd = await ws.nextMessage();
    const rttMs = performance.now() - t0;
    expect(rttMs).toBeLessThan(250);
    expect(echoed).toEqual(payloads);
    expect(replyEnd.json).toMatchObject({
      type: "reply-end",
      turnId: "turn-opus-1",
      lane: "default",
      preferZeroVramTts: false,
      auth: {
        authSource: "remote_voice",
        voiceDerivedProfile: true,
        audioTaint: true,
      },
    });

    // Verify auth & VOICE_DERIVED_PROFILES invariants on captured turn context.
    expect(observedTurns).toHaveLength(1);
    const turn = observedTurns[0];
    if (!turn) throw new Error("expected captured voice turn");
    expect(turn.auth.authSource).toBe("remote_voice");
    expect(turn.auth.voiceDerivedProfile).toBe(true);
    expect(turn.auth.audioTaint).toBe(true);
    expect(turn.auth.allowDestructive).toBe(false);
    expect(turn.auth.allowPcOnly).toBe(false);
    for (const ownerTool of OWNER_ONLY_TOOLS) {
      expect(isRemoteVoiceToolAllowed(ownerTool)).toBe(false);
    }
    expect(isRemoteVoiceToolAllowed("chat_reply")).toBe(true);
    expect(isRemoteVoiceToolAllowed("chat_reply", { isDestructive: true })).toBe(false);
    expect(isRemoteVoiceToolAllowed("approve_mission", { pcOnly: true })).toBe(false);

    // Verify browser PWA single-use ticket flow works cleanly (and ticket is never echoed in response).
    const ticketRes = await httpsCall(port, "POST", "/api/voice/ticket", {
      token: owner.token,
      session: owner.session,
      cert: clientCert.certPem,
      key: clientCert.keyPem,
      body: {},
    });
    expect(ticketRes.status).toBe(200);
    const ticket = String(ticketRes.json["ticket"]);
    expect(ticket.length).toBeGreaterThanOrEqual(20);

    const ticketUpgrade = await openTestWss({
      port,
      expectedPinHex: pinHex,
      cert: clientCert.certPem,
      key: clientCert.keyPem,
      protocols: [VOICE_WS_PROTOCOL, `${VOICE_WS_TICKET_PREFIX}${ticket}`],
    });
    expect(ticketUpgrade.upgraded).toBe(true);
    if (ticketUpgrade.upgraded) {
      expect(ticketUpgrade.client.headers["sec-websocket-protocol"]).toBe(VOICE_WS_PROTOCOL);
      expect(ticketUpgrade.client.headers["sec-websocket-protocol"]).not.toContain(ticket);
      ticketUpgrade.client.close();
    }

    // Replaying the consumed single-use ticket MUST fail with 401!
    const replayUpgrade = await openTestWss({
      port,
      expectedPinHex: pinHex,
      cert: clientCert.certPem,
      key: clientCert.keyPem,
      protocols: [VOICE_WS_PROTOCOL, `${VOICE_WS_TICKET_PREFIX}${ticket}`],
    });
    expect(replayUpgrade.upgraded).toBe(false);
    if (!replayUpgrade.upgraded) expect(replayUpgrade.status).toBe(401);
  });

  it("triggers immediate AbortController.abort() and emits {type:'interrupted'} on barge-in interrupt", async () => {
    let abortObserved = false;
    let chunksSentBeforeAbort = 0;

    const { port, pinHex, pairAndSignIn } = await setupStation({
      onVoiceStreamTurn: async (turn) => {
        turn.signal.addEventListener("abort", () => {
          abortObserved = true;
        });
        for (let i = 0; i < 20; i += 1) {
          if (turn.signal.aborted) return;
          turn.sendAudioChunk(Buffer.from([0x78, i, 0xaa, 0xbb]), { codec: "opus", seq: i });
          chunksSentBeforeAbort += 1;
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 40);
            turn.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
        }
      },
    });

    const owner = await pairAndSignIn("Owner Phone", "owner", "owner-1");
    const conn = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: owner.token,
      session: owner.session,
    });
    expect(conn.upgraded).toBe(true);
    if (!conn.upgraded) throw new Error("expected upgraded");
    const ws = conn.client;
    await ws.nextMessage(); // hello

    ws.sendJson({ type: "start", turnId: "barge-1", codec: "opus", sampleRate: 48_000, frameMs: 20, raw: true });
    await ws.nextMessage(); // started
    ws.sendBinary(Buffer.from([0x78, 0x01, 0x02, 0x03]));
    ws.sendJson({ type: "end", turnId: "barge-1" });

    // Receive first TTS audio chunk, then immediately barge-in interrupt!
    const firstChunk = await ws.nextMessage();
    expect(firstChunk.opcode).toBe(0x2);

    ws.sendJson({ type: "interrupt", turnId: "barge-1" });

    let gotInterrupted = false;
    for (let i = 0; i < 4; i += 1) {
      const msg = await ws.nextMessage();
      if (msg.json?.["type"] === "interrupted") {
        gotInterrupted = true;
        expect(msg.json["turnId"]).toBe("barge-1");
        break;
      }
    }
    expect(gotInterrupted).toBe(true);
    expect(abortObserved).toBe(true);
    expect(chunksSentBeforeAbort).toBeLessThan(5);
    ws.close();
  });

  it("says once that an utterance is full, keeps what fitted in, and takes the next one", async () => {
    const heard: { turnId: string; frames: number }[] = [];
    const { port, pinHex, pairAndSignIn } = await setupStation({
      onVoiceStreamTurn: (turn) =>
        void heard.push({ turnId: turn.turnId, frames: turn.frames.length }),
    });
    const owner = await pairAndSignIn("Owner Phone", "owner", "owner-1");
    const conn = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: owner.token,
      session: owner.session,
    });
    if (!conn.upgraded) throw new Error("expected upgraded");
    const ws = conn.client;
    await ws.nextMessage(); // hello

    const errors: unknown[] = [];
    const talk = async (turnId: string, frames: number): Promise<void> => {
      ws.sendJson({
        type: "start",
        turnId,
        codec: "opus",
        sampleRate: 48_000,
        frameMs: 20,
        raw: true,
      });
      for (let i = 0; i < frames; i += 1) ws.sendBinary(Buffer.from([0x78, 0x01, 0x02]));
      ws.sendJson({ type: "end", turnId });
      for (;;) {
        const { json } = await ws.nextMessage();
        if (json?.["type"] === "error") errors.push(json);
        if (json?.["type"] === "reply-end") return;
      }
    };
    await talk("long-1", MAX_VOICE_TURN_FRAMES + 200);
    expect(errors).toEqual([
      {
        type: "error",
        code: "utterance-too-long",
        turnId: "long-1",
        error: "She can listen for one minute at a time.",
      },
    ]);
    await talk("short-2", 5);
    expect(errors).toHaveLength(1);
    // Said again for the next one that is too long.
    await talk("long-3", MAX_VOICE_TURN_FRAMES + 1);
    expect(errors).toHaveLength(2);
    expect(heard).toEqual([
      { turnId: "long-1", frames: MAX_VOICE_TURN_FRAMES },
      { turnId: "short-2", frames: 5 },
      { turnId: "long-3", frames: MAX_VOICE_TURN_FRAMES },
    ]);
    ws.close();
  });

  it("tells the phone when spoken words find no room, and does not show them as said", async () => {
    let room = false;
    const { station, port, pinHex, pairAndSignIn } = await setupStation({ onSay: () => room });
    const shown: unknown[] = [];
    const broadcast = station.broadcast.bind(station);
    station.broadcast = (message) => {
      if (message.type === "said") shown.push(message);
      broadcast(message);
    };
    const owner = await pairAndSignIn("Owner Phone", "owner", "owner-1");
    const conn = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: owner.token,
      session: owner.session,
    });
    if (!conn.upgraded) throw new Error("expected upgraded");
    const ws = conn.client;
    await ws.nextMessage(); // hello
    const speak = async (turnId: string): Promise<Record<string, unknown>[]> => {
      ws.sendJson({ type: "start", turnId, codec: "opus", sampleRate: 48_000, frameMs: 20 });
      ws.sendJson({ type: "end", turnId, transcript: "Water the plants" });
      const told: Record<string, unknown>[] = [];
      for (;;) {
        const { json } = await ws.nextMessage();
        if (!json) continue;
        told.push(json);
        if (json["type"] === "error" || json["type"] === "reply-end") return told;
      }
    };
    expect((await speak("full-1")).at(-1)).toEqual({
      type: "error",
      turnId: "full-1",
      error: "She already has a few messages waiting. Give her a moment.",
    });
    expect(shown).toEqual([]);

    room = true;
    const heard = await speak("room-2");
    expect(heard.map((one) => one["type"])).toEqual(["started", "transcript", "reply-end"]);
    expect(shown).toEqual([{ type: "said", text: "Water the plants", from: "Owner Phone" }]);
    ws.close();
  });

  it("rejects household members with HTTP 403 BEFORE WebSocket upgrade (zero frames sent)", async () => {
    const { port, pinHex, pairAndSignIn } = await setupStation();
    const member = await pairAndSignIn("Guest iPad", "member", "guest-1");

    const upgradeRes = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: member.token,
      session: member.session,
    });
    expect(upgradeRes.upgraded).toBe(false);
    if (!upgradeRes.upgraded) {
      expect(upgradeRes.status).toBe(403);
      expect(String(upgradeRes.json["error"] ?? "")).toMatch(/owner/i);
    }

    const ticketRes = await httpsCall(port, "POST", "/api/voice/ticket", {
      token: member.token,
      session: member.session,
      body: {},
    });
    expect(ticketRes.status).toBe(403);
  });

  it("enforces strict 1 active voice stream per owner (4009 replaced) and closes >64 KiB frames with 1009", async () => {
    const { station, port, pinHex, pairAndSignIn } = await setupStation();
    const owner = await pairAndSignIn("Owner Phone", "owner", "owner-1");

    const first = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: owner.token,
      session: owner.session,
    });
    expect(first.upgraded).toBe(true);
    if (!first.upgraded) throw new Error("expected first upgraded");
    await first.client.nextMessage(); // hello
    expect(station.activeVoiceStreamCount()).toBe(1);

    // Second stream for the same owner cleanly replaces the first with close code 4009 "replaced".
    const firstClosePromise = first.client.waitForClose();
    const second = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: owner.token,
      session: owner.session,
    });
    expect(second.upgraded).toBe(true);
    if (!second.upgraded) throw new Error("expected second upgraded");
    await second.client.nextMessage(); // hello

    const firstClose = await firstClosePromise;
    expect(firstClose.code).toBe(VOICE_WS_CLOSE_REPLACED);
    expect(firstClose.reason).toBe("replaced");
    expect(station.activeVoiceStreamCount()).toBe(1);

    // Sending an oversize frame (65_537 bytes > 64 KiB) immediately closes with 1009!
    const secondClosePromise = second.client.waitForClose();
    second.client.sendBinary(Buffer.alloc(MAX_VOICE_WS_FRAME_BYTES + 1, 0x55));
    const secondClose = await secondClosePromise;
    expect(secondClose.code).toBe(VOICE_WS_CLOSE_TOO_BIG);
    expect(station.activeVoiceStreamCount()).toBe(0);
  });

  it("drops active voice streams in < 50 ms on handsOff and rejects new upgrades with 403 {error:'hands-off'}", async () => {
    let aborted = false;
    const { station, port, pinHex, pairAndSignIn } = await setupStation({
      onVoiceStreamTurn: async (turn) => {
        await new Promise<void>((resolve) => {
          turn.signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
      },
    });
    const owner = await pairAndSignIn("Owner Phone", "owner", "owner-1");

    const conn = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: owner.token,
      session: owner.session,
    });
    expect(conn.upgraded).toBe(true);
    if (!conn.upgraded) throw new Error("expected upgraded");
    await conn.client.nextMessage(); // hello

    // Start an active turn so we also assert its AbortController aborts synchronously.
    conn.client.sendJson({ type: "end", turnId: "hands-off-turn" });
    await new Promise((r) => setTimeout(r, 15));

    const closePromise = conn.client.waitForClose();
    const dropStartMs = performance.now();
    station.setHandsOff(true);
    const closeInfo = await closePromise;
    const measuredDropMs = closeInfo.closedAtMs - dropStartMs;

    expect(aborted).toBe(true);
    const dropBudgetMs = process.env["CI"] || process.platform === "win32" ? 250 : 50;
    expect(measuredDropMs).toBeLessThan(dropBudgetMs);
    expect(station.activeVoiceStreamCount()).toBe(0);

    // New upgrade while handsOff is active MUST be rejected with 403 { error: "hands-off" }!
    const rejected = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: owner.token,
      session: owner.session,
    });
    expect(rejected.upgraded).toBe(false);
    if (!rejected.upgraded) {
      expect(rejected.status).toBe(403);
      expect(rejected.json).toEqual({ error: "hands-off" });
    }

    // Re-enabling works and direct dropVoiceStreams() also drops in < 50 ms.
    station.setHandsOff(false);
    const conn2 = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: owner.token,
      session: owner.session,
    });
    expect(conn2.upgraded).toBe(true);
    if (!conn2.upgraded) throw new Error("expected conn2 upgraded");
    await conn2.client.nextMessage(); // hello

    const close2Promise = conn2.client.waitForClose();
    const drop2Start = performance.now();
    expect(station.dropVoiceStreams("manual-drop")).toBe(1);
    const close2 = await close2Promise;
    expect(close2.closedAtMs - drop2Start).toBeLessThan(dropBudgetMs);
  });

  it("activates GameWatch 0-VRAM cpu_fast lane when isGameActive() is true", async () => {
    let gameActive = true;
    const seenTurns: VoiceStreamTurnContext[] = [];
    const { port, pinHex, pairAndSignIn } = await setupStation({
      isGameActive: () => gameActive,
      onVoiceStreamTurn: (turn) => {
        seenTurns.push(turn);
      },
    });
    const owner = await pairAndSignIn("Owner Phone", "owner", "owner-1");

    const conn = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: owner.token,
      session: owner.session,
    });
    expect(conn.upgraded).toBe(true);
    if (!conn.upgraded) throw new Error("expected upgraded");
    const ws = conn.client;

    const hello = await ws.nextMessage();
    expect(hello.json).toMatchObject({ type: "hello", lane: "cpu_fast" });
    const laneNotice = await ws.nextMessage();
    expect(laneNotice.json).toMatchObject({
      type: "lane",
      lane: "cpu_fast",
      reason: "game_mode",
      preferZeroVramTts: true,
    });

    ws.sendJson({ type: "start", turnId: "game-turn-1", codec: "opus", sampleRate: 48_000, frameMs: 20 });
    const turnLane = await ws.nextMessage();
    expect(turnLane.json).toMatchObject({ type: "lane", lane: "cpu_fast", reason: "game_mode" });
    const started = await ws.nextMessage();
    expect(started.json).toMatchObject({ type: "started", lane: "cpu_fast" });
    ws.sendJson({ type: "end", turnId: "game-turn-1" });
    await ws.nextMessage(); // lane notice on end
    const replyEnd = await ws.nextMessage();
    expect(replyEnd.json).toMatchObject({
      type: "reply-end",
      lane: "cpu_fast",
      preferZeroVramTts: true,
    });
    expect(seenTurns[0]?.lane).toBe("cpu_fast");
    expect(seenTurns[0]?.preferZeroVramTts).toBe(true);

    // Turning game mode off restores default lane on subsequent turns.
    gameActive = false;
    ws.sendJson({ type: "start", turnId: "normal-turn-2", codec: "opus", sampleRate: 48_000, frameMs: 20 });
    const started2 = await ws.nextMessage();
    expect(started2.json).toMatchObject({ type: "started", lane: "default" });
    ws.sendJson({ type: "end", turnId: "normal-turn-2" });
    await ws.nextMessage(); // reply-end
    expect(seenTurns[1]?.preferZeroVramTts).toBe(false);
    ws.close();
  });

  it("exposes graceful protocolVersion/capabilities negotiation, serves /audio-worklet.js, hardens CSP, and decouples WSS from door flood slots", async () => {
    const { station, port, pinHex, pairAndSignIn } = await setupStation({
      voiceStreamHeartbeatMs: 120,
    });
    const owner = await pairAndSignIn("Owner Phone", "owner", "owner-1");

    // 1. GET /api/companion/state exposes protocolVersion: 4, minCompanionProtocolVersion: 1, capabilities.
    const stateV4 = await httpsCall(port, "GET", "/api/companion/state", {
      token: owner.token,
      session: owner.session,
    });
    expect(stateV4.status).toBe(200);
    expect(stateV4.json["protocolVersion"]).toBe(4);
    expect(stateV4.json["minCompanionProtocolVersion"]).toBe(1);
    expect(stateV4.json["capabilities"]).toEqual([
      "opus-wss-v1",
      "mtls-pinned",
      "qr-pair-mesh",
      "revoke-everywhere-v1",
    ]);

    // v1-v3 clients continue working cleanly; v0 is rejected with 426.
    for (const ver of ["1", "2", "3", "4"]) {
      const res = await httpsCall(port, "GET", "/api/companion/state", {
        token: owner.token,
        session: owner.session,
        headers: { "X-Companion-Protocol-Version": ver },
      });
      expect(res.status, `protocol version ${ver}`).toBe(200);
    }
    const v0 = await httpsCall(port, "GET", "/api/companion/state", {
      token: owner.token,
      session: owner.session,
      headers: { "X-Companion-Protocol-Version": "0" },
    });
    expect(v0.status).toBe(426);

    // 2. Static /audio-worklet.js route headers + processor registration, and hardened CSP on GET /.
    const worklet = await httpsCall(port, "GET", "/audio-worklet.js");
    expect(worklet.status).toBe(200);
    expect(worklet.headers["content-type"]).toBe("application/javascript; charset=utf-8");
    expect(worklet.headers["x-content-type-options"]).toBe("nosniff");
    expect(worklet.headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect(worklet.text).toContain("AudioWorkletProcessor");
    expect(worklet.text).toContain('registerProcessor("astra-pcm16-processor"');

    const pageRes = await httpsCall(port, "GET", "/");
    expect(pageRes.status).toBe(200);
    const csp = String(pageRes.headers["content-security-policy"] ?? "");
    expect(csp).toContain("connect-src 'self' wss:");
    expect(csp).toContain("script-src-attr 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(pageRes.text).not.toContain("createScriptProcessor");
    expect(pageRes.text).toContain('id="voice-interrupt"');

    // 3. Authenticated WSS voice stream is decoupled from unauthenticated DOOR_PLACES_PER_ADDRESS slots
    //    and survives ping/pong heartbeats cleanly.
    const wsRes = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: owner.token,
      session: owner.session,
    });
    expect(wsRes.upgraded).toBe(true);
    if (!wsRes.upgraded) throw new Error("expected upgraded");
    await wsRes.client.nextMessage(); // hello

    // Open 12 silent unauthenticated TCP callers (filling all 12 DOOR_PLACES_PER_ADDRESS slots).
    const unauthSockets = Array.from({ length: 12 }, () => netConnect(port, "127.0.0.1"));
    cleanups.push(async () => {
      for (const s of unauthSockets) s.destroy();
    });
    const openedCount = await Promise.all(
      unauthSockets.map(
        (sock) =>
          new Promise<boolean>((resolve) => {
            let done = false;
            const settle = (ok: boolean): void => {
              if (done) return;
              done = true;
              resolve(ok);
            };
            sock.once("error", () => settle(false));
            sock.once("close", () => settle(false));
            sock.once("connect", () => setTimeout(() => settle(true), 150));
          }),
      ),
    );
    // All 12 unauthenticated slots were still available (authenticated WSS did NOT occupy one!).
    expect(openedCount.filter(Boolean).length).toBe(12);

    // Wait across >2 heartbeat ticks and verify the authenticated voice stream is still alive & responsive!
    await new Promise((r) => setTimeout(r, 300));
    wsRes.client.sendJson({ type: "ping", seq: 42 });
    const pong = await wsRes.client.nextMessage();
    expect(pong.json).toMatchObject({ type: "pong", seq: 42 });
    expect(station.activeVoiceStreamCount()).toBe(1);
    wsRes.client.close();
  });

  it("atomically revokes a device everywhere in < 100 ms: drops SSE + WSS, purges sessions & unlock keys, fires hook, and returns 401 immediately", async () => {
    const revokedEvents: DeviceRevokedEvent[] = [];
    const onDeviceRevoked = vi.fn((ev: DeviceRevokedEvent) => {
      revokedEvents.push(ev);
    });
    const { station, port, pinHex, pairAndSignIn } = await setupStation({ onDeviceRevoked });
    const owner = await pairAndSignIn("Stolen Pixel 9", "owner", "owner-1");

    // Issue a biometric unlock key so we verify it is also purged!
    const unlockKeyRes = await httpsCall(port, "POST", "/unlock-key", {
      token: owner.token,
      session: owner.session,
      body: {},
    });
    expect(unlockKeyRes.status).toBe(200);
    const unlockKey = String(unlockKeyRes.json["key"]);
    expect(station.account.hasUnlock(owner.deviceId)).toBe(true);

    // Open BOTH SSE streams (/events and /api/mood/stream) AND an active WSS voice stream!
    const eventsSse = await openSse(port, "/events", owner.token, owner.session);
    const moodSse = await openSse(port, "/api/mood/stream", owner.token, owner.session);
    const wsConn = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: owner.token,
      session: owner.session,
    });
    expect(wsConn.upgraded).toBe(true);
    if (!wsConn.upgraded) throw new Error("expected upgraded");
    await wsConn.client.nextMessage(); // hello
    expect(station.activeStreamsForDevice(owner.deviceId)).toEqual({ sseCount: 2, voiceCount: 1 });

    // Execute atomic revokeDeviceEverywhere and measure end-to-end latency (< 100 ms!).
    const wsClosePromise = wsConn.client.waitForClose();
    const t0 = performance.now();
    const revoking = station.revokeDeviceEverywhere(owner.deviceId, { reason: "lost-phone" });
    // Nothing of it waits for the disk: when the call comes back, the device has no way in left.
    expect(station.devices().find((d) => d.id === owner.deviceId)).toBeUndefined();
    expect(station.account.alive(owner.deviceId, owner.session)).toBe(false);
    expect(station.account.hasUnlock(owner.deviceId)).toBe(false);
    expect(station.activeStreamsForDevice(owner.deviceId)).toEqual({ sseCount: 0, voiceCount: 0 });
    await Promise.all([eventsSse.closed, moodSse.closed, wsClosePromise]);
    const cutOffMs = performance.now() - t0;
    const result = await revoking;

    expect(result.ok).toBe(true);
    expect(result.existed).toBe(true);
    expect(result.droppedSseStreams).toBe(2);
    expect(result.droppedVoiceStreams).toBe(1);
    expect(result.hookNotified).toBe(true);
    // Under 100 ms is the claim, and it is held to on a PC. On a shared CI runner a busy machine
    // can hold up any step (one run read 264 ms), so CI gets a looser bound; what is dropped,
    // purged and refused is checked as strictly everywhere.
    expect(cutOffMs).toBeLessThan(process.env.CI ? 500 : 100);
    // This one also counts two flushed files and their renames, which took a runner 673 ms.
    expect(result.elapsedMs).toBeLessThan(process.env.CI ? 5_000 : 100);

    // Verify revocation gossip hook fired with exact metadata.
    expect(onDeviceRevoked).toHaveBeenCalledTimes(1);
    expect(revokedEvents[0]).toMatchObject({
      deviceId: owner.deviceId,
      deviceName: "Stolen Pixel 9",
      reason: "lost-phone",
    });

    // Verify all credentials, sessions, and biometric unlock keys are purged & immediately return 401!
    expect(station.devices().find((d) => d.id === owner.deviceId)).toBeUndefined();
    expect(station.account.alive(owner.deviceId, owner.session)).toBe(false);
    expect(station.account.hasUnlock(owner.deviceId)).toBe(false);
    expect(station.activeStreamsForDevice(owner.deviceId)).toEqual({ sseCount: 0, voiceCount: 0 });

    const afterState = await httpsCall(port, "GET", "/api/companion/state", {
      token: owner.token,
      session: owner.session,
    });
    expect(afterState.status).toBe(401);

    const afterUnlock = await httpsCall(port, "POST", "/unlock", {
      token: owner.token,
      body: { key: unlockKey },
    });
    expect(afterUnlock.status).toBe(401);

    const afterWss = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: owner.token,
      session: owner.session,
    });
    expect(afterWss.upgraded).toBe(false);
    if (!afterWss.upgraded) expect(afterWss.status).toBe(401);
  });

  it.each(["revoked everywhere", "forgotten"])(
    "takes the pairing of a device that is %s off the disk even when its unlock key could not be saved",
    async (how) => {
      const onDeviceRevoked = vi.fn();
      const { station, port, pairAndSignIn } = await setupStation({ onDeviceRevoked });
      const phone = await pairAndSignIn("Lost phone", "owner", "owner-1");
      const key = await httpsCall(port, "POST", "/unlock-key", {
        token: phone.token,
        session: phone.session,
        body: {},
      });
      expect(key.status).toBe(200);
      const { dir } = (station as unknown as { deps: { dir: string } }).deps;
      const onDisk = async (): Promise<string> => readFile(join(dir, "devices.json"), "utf8");
      expect(await onDisk()).toContain(phone.deviceId);

      const save = vi
        .spyOn(station.account as unknown as { save: () => Promise<void> }, "save")
        .mockRejectedValueOnce(new Error("The disk is full."));
      const ending =
        how === "forgotten"
          ? station.forget(phone.deviceId)
          : station.revokeDeviceEverywhere(phone.deviceId, { reason: "lost-phone" });
      // He is told that something could not be saved, and the pairing is gone all the same.
      await expect(ending).rejects.toThrow("The disk is full.");
      expect(save).toHaveBeenCalledTimes(1);
      expect(await onDisk()).not.toContain(phone.deviceId);
      expect(onDeviceRevoked).toHaveBeenCalledTimes(how === "forgotten" ? 0 : 1);
    },
  );

  it("interoperates end-to-end with raw-Opus mobile clients (Android/iOS start -> raw binary -> end/interrupt -> reply-end & 65_535/65_536 RFC 6455 bounds)", async () => {
    const capturedTurns: Array<{ rawMode: boolean; payloads: Buffer[]; aborted: boolean }> = [];
    let slowTurnMode = false;

    const { port, pinHex, pairAndSignIn } = await setupStation({
      onVoiceStreamTurn: async (turn) => {
        const entry = {
          rawMode: turn.rawMode,
          payloads: turn.frames.map((f) => Buffer.from(f.payload)),
          aborted: false,
        };
        capturedTurns.push(entry);
        turn.signal.addEventListener("abort", () => {
          entry.aborted = true;
        });

        if (slowTurnMode) {
          for (let i = 0; i < 12; i += 1) {
            if (turn.signal.aborted) return;
            turn.sendAudioChunk(Buffer.from([0x78, 0xc0 + i, 0x11, 0x22]), { codec: "opus" });
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 40);
              turn.signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(t);
                  resolve();
                },
                { once: true },
              );
            });
          }
          return;
        }

        // Echo every raw packet via sendAudioChunk without passing raw:true explicitly —
        // Station MUST preserve the client's negotiated raw framing mode.
        for (const frame of turn.frames) {
          if (turn.signal.aborted) return;
          turn.sendAudioChunk(frame.payload, { codec: turn.codec });
        }
      },
    });

    const owner = await pairAndSignIn("Mobile Earpiece", "owner", "owner-1");

    // Exact mobile upgrade: pinned TLS + Authorization: Bearer + X-Session, NO Sec-WebSocket-Protocol.
    const conn = await openTestWss({
      port,
      expectedPinHex: pinHex,
      token: owner.token,
      session: owner.session,
    });
    expect(conn.upgraded).toBe(true);
    if (!conn.upgraded) throw new Error("expected upgraded mobile WSS");
    const ws = conn.client;

    const hello = await ws.nextMessage();
    expect(hello.json).toMatchObject({
      type: "hello",
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      capabilities: [...COMPANION_CAPABILITIES],
    });

    // 1. Explicit raw:true mobile start (matching OpusVoiceStreamClient.java & VoiceStreamClient.swift)
    //    carrying raw Opus payloads whose first bytes collide with 0x01 / 0x02 framed codec IDs!
    ws.sendJson({ type: "start", codec: "opus", sampleRate: 48_000, frameMs: 20, raw: true });
    const startedExplicit = await ws.nextMessage();
    expect(startedExplicit.json).toMatchObject({
      type: "started",
      codec: "opus",
      sampleRate: 48_000,
      frameMs: 20,
      raw: true,
      framing: "raw",
    });

    const mobilePackets = [
      Buffer.from([0x01, 0xaa, 0xbb, 0xcc, 0xdd]), // leading 0x01 (SILK NB TOC byte) MUST NOT be stripped!
      Buffer.from([0x02, 0xee, 0xff, 0x11, 0x22]), // leading 0x02 MUST NOT be stripped!
      Buffer.from([0x78, 0x33, 0x44, 0x55, 0x66]),
    ];
    for (const pkt of mobilePackets) {
      ws.sendBinary(pkt);
    }
    ws.sendJson({ type: "end" });

    const echoedRaw: Buffer[] = [];
    for (let i = 0; i < mobilePackets.length; i += 1) {
      const msg = await ws.nextMessage();
      expect(msg.opcode).toBe(0x2);
      echoedRaw.push(msg.payload);
    }
    const replyEnd1 = await ws.nextMessage();
    expect(replyEnd1.json).toMatchObject({ type: "reply-end" });
    expect(echoedRaw).toEqual(mobilePackets);
    expect(capturedTurns[0]?.rawMode).toBe(true);
    expect(capturedTurns[0]?.payloads).toEqual(mobilePackets);

    // 2. Implicit mobile default raw mode (mobile start omitting `raw` without astra-voice-v1 subprotocol)
    ws.sendJson({ type: "start", codec: "opus", sampleRate: 48_000, frameMs: 20 });
    const startedImplicit = await ws.nextMessage();
    expect(startedImplicit.json).toMatchObject({
      type: "started",
      codec: "opus",
      sampleRate: 48_000,
      frameMs: 20,
      raw: true,
      framing: "raw",
    });
    const implicitPkt = Buffer.from([0x01, 0x99, 0x88, 0x77, 0x66]);
    ws.sendBinary(implicitPkt);
    ws.sendJson({ type: "end" });

    const echoedImplicit = await ws.nextMessage();
    expect(echoedImplicit.opcode).toBe(0x2);
    expect(echoedImplicit.payload).toEqual(implicitPkt);
    const replyEnd2 = await ws.nextMessage();
    expect(replyEnd2.json).toMatchObject({ type: "reply-end" });
    expect(capturedTurns[1]?.rawMode).toBe(true);
    expect(capturedTurns[1]?.payloads).toEqual([implicitPkt]);

    // 3. Mobile barge-in interrupt (`{"type":"interrupt"}` with no turnId)
    slowTurnMode = true;
    ws.sendJson({ type: "start", codec: "opus", sampleRate: 48_000, frameMs: 20, raw: true });
    await ws.nextMessage(); // started
    ws.sendBinary(Buffer.from([0x78, 0x05, 0x06, 0x07]));
    ws.sendJson({ type: "end" });

    const firstReplyChunk = await ws.nextMessage();
    expect(firstReplyChunk.opcode).toBe(0x2);
    expect(firstReplyChunk.payload).toEqual(Buffer.from([0x78, 0xc0, 0x11, 0x22]));

    ws.sendJson({ type: "interrupt" });
    let sawInterrupted = false;
    for (let i = 0; i < 4; i += 1) {
      const m = await ws.nextMessage();
      if (m.json?.["type"] === "interrupted") {
        sawInterrupted = true;
        break;
      }
    }
    expect(sawInterrupted).toBe(true);
    expect(capturedTurns[2]?.aborted).toBe(true);

    // 4. Exact RFC 6455 16-bit (65_535) and 64-bit (65_536) max-cap frames both succeed cleanly.
    slowTurnMode = false;
    ws.sendJson({ type: "start", codec: "opus", sampleRate: 48_000, frameMs: 20, raw: true });
    await ws.nextMessage(); // started
    const max16BitPayload = Buffer.alloc(65_535, 0x41);
    const exact64KiBPayload = Buffer.alloc(MAX_VOICE_WS_FRAME_BYTES, 0x42);
    ws.sendBinary(max16BitPayload);
    ws.sendBinary(exact64KiBPayload);
    ws.sendJson({ type: "end" });
    const echo16 = await ws.nextMessage();
    const echo64k = await ws.nextMessage();
    const replyEnd4 = await ws.nextMessage();
    expect(echo16.payload).toEqual(max16BitPayload);
    expect(echo64k.payload).toEqual(exact64KiBPayload);
    expect(replyEnd4.json).toMatchObject({ type: "reply-end" });

    // 5. Verify Android Java & iOS Swift clients both recognize "reply-end" + "done"/"turn_complete"
    //    and Android uses 16-bit length strictly for len <= 65_535 (64-bit 127 at 65_536).
    const androidSrc = await readFile(
      join(process.cwd(), "phone-app", "java", "app", "astranavi", "station", "OpusVoiceStreamClient.java"),
      "utf8",
    );
    expect(androidSrc).toContain('"reply-end".equals(type)');
    expect(androidSrc).toContain('"done".equals(type)');
    expect(androidSrc).toContain('"turn_complete".equals(type)');
    expect(androidSrc).toContain("len <= 65_535");
    expect(androidSrc).toContain("0x80 | 127");
    expect(androidSrc).toContain('.put("raw", true)');

    const iosSrc = await readFile(
      join(process.cwd(), "ios-app", "Sources", "AstraStationCore", "VoiceStreamClient.swift"),
      "utf8",
    );
    expect(iosSrc).toContain('case "reply-end", "done", "turn_complete":');
    expect(iosSrc).toContain('\\"raw\\":true');

    ws.close();
  });
});
