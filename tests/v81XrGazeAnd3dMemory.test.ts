import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import { createServer as createNetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { FourDeviceLeaseLedger, type ContinuityEndpoint } from "../src/core/continuity.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  auditErasureCanaryResiduals,
  ErasureReceiptStore,
  executeCryptographicErasure,
  verifyErasureCascadeReceipt,
} from "../src/core/erasureCascade.ts";
import {
  assertPqcTlsHandshake,
  buildPqcTlsClientOptions,
  PQC_TLS_HYBRID_GROUP,
} from "../src/core/pqcTls.ts";
import {
  SPATIAL_GAME_MODE_PAUSED_CODE,
  SPATIAL_MEMORY_COMPARTMENT_ID,
  SPATIAL_MEMORY_DISABLED_CODE,
  SPATIAL_OBJECT_MEMORY_SEALED_FILE,
  SPATIAL_RAW_MEDIA_FORBIDDEN_CODE,
  SpatialObjectMemoryError,
  SpatialObjectMemoryStore,
} from "../src/core/spatialObjectMemory.ts";
import { Station } from "../src/core/station.ts";
import {
  CONTINUITY_STREAM_PATH,
  CONTINUITY_WS_PROTOCOL,
  PC_ONLY_ACTION_REJECTED_CODE,
} from "../src/core/stationContinuityWs.ts";
import { encodeWsFrame, WsFrameDecoder } from "../src/core/stationVoiceStream.ts";
import {
  AMBIENT_GESTURE_MIN_CONFIDENCE,
  AMBIENT_GESTURE_MIN_DWELL_MS,
  AMBIENT_GESTURE_SLA_MS,
  AmbientMicroGestureEventSchema,
  XrAmbientGestureBus,
} from "../src/core/xrAmbientGestureBus.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { findCanaries, listFiles, memoryKeyring, textNeedles } from "./helpers/zpDataDir.ts";

const execFileAsync = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "..");

const ipcHandlers = new Map<string, (event: { sender: unknown }, ...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: {
    handle: (ch: string, fn: (event: { sender: unknown }, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(ch, fn);
    },
    removeHandler: (ch: string) => {
      ipcHandlers.delete(ch);
    },
  },
}));

const activeServers: { close(): Promise<void> | void }[] = [];
const activeDirs: string[] = [];
const activeSockets: tls.TLSSocket[] = [];
const activeDaemons: AstraDaemon[] = [];

afterEach(async () => {
  for (const sock of activeSockets.splice(0)) {
    try {
      sock.destroy();
    } catch {
      // ignore
    }
  }
  for (const daemon of activeDaemons.splice(0)) {
    await daemon.stop().catch(() => undefined);
  }
  for (const srv of activeServers.splice(0)) {
    await Promise.resolve(srv.close()).catch(() => undefined);
  }
  for (const dir of activeDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  ipcHandlers.clear();
});

function pickFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createNetServer();
    srv.unref();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function pinnedPqcHttpsJson(
  port: number,
  expectedCertSha256: string,
  path: string,
  options: {
    method?: string;
    token?: string;
    session?: string;
    body?: Record<string, unknown>;
  } = {},
): Promise<{ status: number; json: Record<string, unknown>; negotiatedGroup: string | null }> {
  return new Promise((resolveReq, rejectReq) => {
    const bodyStr = options.body ? JSON.stringify(options.body) : "";
    let negotiatedGroup: string | null = null;
    const req = https.request(
      buildPqcTlsClientOptions({
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        rejectUnauthorized: false,
        checkServerIdentity: (_host: string, cert: { raw: Buffer }) => {
          const actual = createHash("sha256").update(cert.raw).digest("hex").toUpperCase();
          if (actual !== expectedCertSha256.toUpperCase()) {
            return new Error(`Pinned TLS SHA-256 mismatch: expected ${expectedCertSha256}, got ${actual}`);
          }
          return undefined;
        },
        headers: {
          Accept: "application/json",
          ...(bodyStr
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(bodyStr, "utf8"),
              }
            : {}),
          ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
          ...(options.session ? { "X-Session": options.session } : {}),
        },
      }),
      (res) => {
        const sock = res.socket as tls.TLSSocket;
        const info = assertPqcTlsHandshake(sock, {
          role: "client",
          requireHybridGroup: true,
          context: `HTTPS ${path}`,
        });
        negotiatedGroup = info.groupName;
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            parsed = { raw };
          }
          resolveReq({ status: res.statusCode ?? 0, json: parsed, negotiatedGroup });
        });
      },
    );
    req.on("error", rejectReq);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

async function startLivePqcStation(): Promise<{
  station: Station;
  port: number;
  certSha256: string;
  token: string;
  session: string;
  deviceId: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), "astra-v81-station-"));
  activeDirs.push(dir);
  const port = await pickFreePort();
  const station = new Station({
    dir,
    port,
    mdns: false,
    onSay: () => true,
    onStop: () => undefined,
  });
  await station.start();
  activeServers.push({ close: () => station.stop() });
  const certSha256 = (station.fingerprint() ?? "").replace(/:/g, "").toUpperCase();
  expect(certSha256).toMatch(/^[0-9A-F]{64}$/);

  const testPassword = "v81-xr-pqc-station-password-2026";
  await station.setAccount("captain", testPassword);
  const { code } = station.beginPairing();
  const pairRes = await pinnedPqcHttpsJson(port, certSha256, "/pair", {
    method: "POST",
    body: { code, name: "Galaxy XR Ambient HUD" },
  });
  expect(pairRes.status).toBe(200);
  expect(pairRes.negotiatedGroup).toBe(PQC_TLS_HYBRID_GROUP);
  const token = String(pairRes.json["token"] ?? "");
  const deviceId = String((pairRes.json["device"] as { id?: string } | undefined)?.id ?? "");

  const signInRes = await pinnedPqcHttpsJson(port, certSha256, "/sign-in", {
    method: "POST",
    token,
    body: { username: "captain", password: testPassword },
  });
  expect(signInRes.status).toBe(200);
  const session = String(signInRes.json["session"] ?? "");

  return { station, port, certSha256, token, session, deviceId };
}

interface PqcContinuityWsHandle {
  readonly endpoint: ContinuityEndpoint;
  readonly negotiatedProtocol: string | null;
  readonly negotiatedGroup: string | null;
  readonly received: Record<string, unknown>[];
  sendJson(payload: Record<string, unknown>): void;
  waitFor(
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  close(): void;
}

function connectPinnedPqcContinuityWs(options: {
  port: number;
  expectedCertSha256: string;
  token: string;
  session: string;
  endpoint: Exclude<ContinuityEndpoint, "desktop">;
}): Promise<PqcContinuityWsHandle> {
  return new Promise((resolveWs, rejectWs) => {
    const wsKey = randomBytes(16).toString("base64");
    const socket = tls.connect(
      buildPqcTlsClientOptions({
        host: "127.0.0.1",
        port: options.port,
        rejectUnauthorized: false,
      }),
    );
    activeSockets.push(socket);

    const received: Record<string, unknown>[] = [];
    const waiters: {
      predicate: (m: Record<string, unknown>) => boolean;
      resolve: (m: Record<string, unknown>) => void;
    }[] = [];
    const decoder = new WsFrameDecoder({ maxFrameBytes: 64 * 1024, requireMasked: false });
    let upgraded = false;
    let headerBuf = Buffer.alloc(0);
    let negotiatedProtocol: string | null = null;
    let negotiatedGroup: string | null = null;

    const dispatch = (msg: Record<string, unknown>): void => {
      received.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w && w.predicate(msg)) {
          waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    };

    const feedWs = (buf: Buffer): void => {
      const { messages } = decoder.push(buf);
      for (const m of messages) {
        if (m.opcode === 0x1) {
          try {
            dispatch(JSON.parse(m.payload.toString("utf8")) as Record<string, unknown>);
          } catch {
            // ignore
          }
        }
      }
    };

    socket.once("secureConnect", () => {
      try {
        const info = assertPqcTlsHandshake(socket, {
          role: "client",
          requireHybridGroup: true,
          context: `WS ${options.endpoint}`,
        });
        negotiatedProtocol = info.protocol;
        negotiatedGroup = info.groupName;
      } catch (err) {
        socket.destroy();
        rejectWs(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      const peerCert = socket.getPeerCertificate(false);
      const actualSha = createHash("sha256").update(peerCert.raw).digest("hex").toUpperCase();
      if (actualSha !== options.expectedCertSha256.toUpperCase()) {
        socket.destroy();
        rejectWs(new Error("PRE_TRANSMIT_TLS_PIN_MISMATCH"));
        return;
      }
      const reqLines = [
        `GET ${CONTINUITY_STREAM_PATH}?endpoint=${encodeURIComponent(options.endpoint)} HTTP/1.1`,
        `Host: 127.0.0.1:${options.port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Protocol: ${CONTINUITY_WS_PROTOCOL}`,
        `Authorization: Bearer ${options.token}`,
        `X-Session: ${options.session}`,
        `X-Astra-Endpoint: ${options.endpoint}`,
        "",
        "",
      ].join("\r\n");
      socket.write(reqLines);
    });

    socket.on("data", (chunk: Buffer) => {
      if (!upgraded) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const sepIdx = headerBuf.indexOf("\r\n\r\n");
        if (sepIdx < 0) return;
        const headText = headerBuf.subarray(0, sepIdx).toString("utf8");
        const rest = headerBuf.subarray(sepIdx + 4);
        if (!headText.startsWith("HTTP/1.1 101")) {
          socket.destroy();
          rejectWs(new Error(`WS upgrade failed: ${headText.split("\r\n")[0]}`));
          return;
        }
        upgraded = true;
        const handle: PqcContinuityWsHandle = {
          endpoint: options.endpoint,
          negotiatedProtocol,
          negotiatedGroup,
          received,
          sendJson(payload: Record<string, unknown>) {
            const bytes = Buffer.from(JSON.stringify(payload), "utf8");
            const mask = randomBytes(4);
            const masked = Buffer.alloc(bytes.length);
            for (let i = 0; i < bytes.length; i += 1) {
              masked[i] = (bytes[i] ?? 0) ^ (mask[i % 4] ?? 0);
            }
            let header: Buffer;
            if (bytes.length < 126) {
              header = Buffer.from([0x81, 0x80 | bytes.length]);
            } else {
              header = Buffer.alloc(4);
              header[0] = 0x81;
              header[1] = 0x80 | 126;
              header.writeUInt16BE(bytes.length, 2);
            }
            socket.write(Buffer.concat([header, mask, masked]));
          },
          waitFor(predicate, timeoutMs = 5_000) {
            const existing = received.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((resWait, rejWait) => {
              const t = setTimeout(
                () => rejWait(new Error("Timed out waiting for WS message")),
                timeoutMs,
              );
              waiters.push({
                predicate,
                resolve: (msg) => {
                  clearTimeout(t);
                  resWait(msg);
                },
              });
            });
          },
          close() {
            try {
              socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
              socket.end();
            } catch {
              socket.destroy();
            }
          },
        };
        if (rest.length > 0) feedWs(rest);
        resolveWs(handle);
        return;
      }
      feedWs(chunk);
    });

    socket.once("error", (err) => {
      if (!upgraded) rejectWs(err);
    });
  });
}

describe("Phase v8.1 Track 2: OpenXR Gaze/Pinch Ambient Bus & Local-Only Encrypted 3D Semantic Object Memory", () => {
  it(
    "1. proves < 300 ms silent gaze+pinch HUD dismiss/snooze/confirm_safe over live X25519MLKEM768 pinned TLS WS while refusing low-confidence, replays, and ALL pcOnly bypasses fail-closed",
    async () => {
      const { station, port, certSha256, token, session } = await startLivePqcStation();

      const xrWs = await connectPinnedPqcContinuityWs({
        port,
        expectedCertSha256: certSha256,
        token,
        session,
        endpoint: "xr_hud",
      });
      const phoneWs = await connectPinnedPqcContinuityWs({
        port,
        expectedCertSha256: certSha256,
        token,
        session,
        endpoint: "phone",
      });
      expect(xrWs.negotiatedProtocol).toBe("TLSv1.3");
      expect(xrWs.negotiatedGroup).toBe(PQC_TLS_HYBRID_GROUP);
      expect(phoneWs.negotiatedGroup).toBe(PQC_TLS_HYBRID_GROUP);

      await Promise.all([
        xrWs.waitFor((m) => m["type"] === "hello"),
        phoneWs.waitFor((m) => m["type"] === "hello"),
      ]);

      xrWs.sendJson({ type: "presence", endpoint: "xr_hud", active: true, glassesWorn: true });
      await xrWs.waitFor((m) => m["type"] === "presence_ack" && m["endpoint"] === "xr_hud");

      // A. Two-step gaze_dwell (>= 250 ms) + hand_pinch -> confirms safe card & broadcasts dismissal to Phone in < 300 ms!
      const safeAction = station.queueContinuityAction({
        title: "Snooze calendar standup 5m",
        command: "calendar_snooze_5m",
        pcOnly: false,
        sourceEndpoint: "xr_hud",
      });

      let seq = 0;
      const sendGestureAndAwaitAck = async (
        gesture: Record<string, unknown>,
      ): Promise<{ ack: Record<string, unknown>; wallMs: number }> => {
        const expectedSeq = Number(gesture["sequence"]);
        const t0 = performance.now();
        xrWs.sendJson({ type: "ambient_gesture", gesture });
        const ack = await xrWs.waitFor(
          (m) =>
            m["type"] === "ambient_gesture_ack" &&
            m["sequence"] === expectedSeq &&
            m["cardId"] === gesture["cardId"],
        );
        return { ack, wallMs: performance.now() - t0 };
      };

      // Step A1: gaze_dwell latches focus on safeAction
      seq += 1;
      const dwellRes = await sendGestureAndAwaitAck({
        modality: "gaze_dwell",
        cardId: safeAction.actionId,
        dwellMs: AMBIENT_GESTURE_MIN_DWELL_MS + 35,
        confidence: 0.93,
        sequence: seq,
        clientTimestampMs: Date.now(),
      });
      expect(dwellRes.ack["ok"]).toBe(true);
      expect(dwellRes.ack["code"]).toBe("GAZE_FOCUS_LATCHED");
      expect(dwellRes.wallMs).toBeLessThan(AMBIENT_GESTURE_SLA_MS);

      // Step A2: hand_pinch (dwellMs=0 on pinch frame itself, using latched gaze focus!) confirms safeAction silently
      seq += 1;
      const pinchRes = await sendGestureAndAwaitAck({
        modality: "hand_pinch",
        cardId: safeAction.actionId,
        requestedAction: "confirm_safe",
        dwellMs: 0,
        confidence: 0.95,
        sequence: seq,
        clientTimestampMs: Date.now(),
      });
      expect(pinchRes.ack["ok"]).toBe(true);
      expect(pinchRes.ack["resolvedAction"]).toBe("confirm_safe");
      expect(pinchRes.ack["approvedSafeCard"]).toBe(true);
      expect(pinchRes.ack["within300MsSla"]).toBe(true);
      expect(pinchRes.wallMs).toBeLessThan(AMBIENT_GESTURE_SLA_MS);
      expect(station.continuityHub.getQueuedAction(safeAction.actionId)?.status).toBe("approved");

      // Cross-device dismissal pushed live over X25519MLKEM768 WS to Phone!
      const phoneDismiss = await phoneWs.waitFor(
        (m) => m["type"] === "notification_dismissed" && m["notificationId"] === safeAction.actionId,
      );
      expect(phoneDismiss["dismissedBy"]).toBe("xr_hud");

      // B. Measure 20 live silent gaze+pinch / double_pinch / head_nod_dismiss / reserved emg_pinch & emg_flick transactions
      const latenciesMs: number[] = [];
      const modalities = [
        { modality: "head_nod_dismiss", action: "dismiss" },
        { modality: "double_pinch", action: "snooze" },
        { modality: "hand_pinch", action: "dismiss" },
        { modality: "emg_pinch", action: "dismiss" },
        { modality: "emg_flick", action: "snooze" },
      ] as const;

      for (let i = 0; i < 20; i += 1) {
        const spec = modalities[i % modalities.length] ?? modalities[0];
        const cardId = `hud_silent_card_${i}`;
        seq += 1;
        const { ack, wallMs } = await sendGestureAndAwaitAck({
          modality: spec.modality,
          cardId,
          requestedAction: spec.action,
          dwellMs: 265,
          confidence: 0.92,
          sequence: seq,
          clientTimestampMs: Date.now(),
        });
        expect(ack["ok"], `iteration ${i}`).toBe(true);
        expect(ack["resolvedAction"]).toBe(spec.action);
        latenciesMs.push(wallMs);
      }

      const sortedLat = [...latenciesMs].sort((a, b) => a - b);
      const p95Ms = sortedLat[Math.ceil(sortedLat.length * 0.95) - 1] ?? 999;
      const maxMs = sortedLat[sortedLat.length - 1] ?? 999;
      expect(p95Ms).toBeLessThan(AMBIENT_GESTURE_SLA_MS);
      expect(maxMs).toBeLessThan(AMBIENT_GESTURE_SLA_MS);

      // C. Fail-closed rejections: low confidence, low dwell, monotonic sequence replay, forbidden approve_pc_only
      // C1. Low confidence (< 0.75)
      seq += 1;
      const lowConf = await sendGestureAndAwaitAck({
        modality: "hand_pinch",
        cardId: "hud_low_conf",
        requestedAction: "dismiss",
        dwellMs: 280,
        confidence: AMBIENT_GESTURE_MIN_CONFIDENCE - 0.15,
        sequence: seq,
        clientTimestampMs: Date.now(),
      });
      expect(lowConf.ack["ok"]).toBe(false);
      expect(lowConf.ack["code"]).toBe("LOW_GESTURE_CONFIDENCE");

      // C2. Insufficient dwell (< 250 ms, no prior latched gaze focus)
      seq += 1;
      const lowDwell = await sendGestureAndAwaitAck({
        modality: "hand_pinch",
        cardId: "hud_low_dwell",
        requestedAction: "dismiss",
        dwellMs: AMBIENT_GESTURE_MIN_DWELL_MS - 100,
        confidence: 0.95,
        sequence: seq,
        clientTimestampMs: Date.now(),
      });
      expect(lowDwell.ack["ok"]).toBe(false);
      expect(lowDwell.ack["code"]).toBe("INSUFFICIENT_GAZE_DWELL");

      // C3. Replay of previously accepted sequence (seq - 2 <= lastAcceptedSeq)
      const replay = await sendGestureAndAwaitAck({
        modality: "head_nod_dismiss",
        cardId: "hud_replay_card",
        requestedAction: "dismiss",
        dwellMs: 280,
        confidence: 0.95,
        sequence: 2,
        clientTimestampMs: Date.now(),
      });
      expect(replay.ack["ok"]).toBe(false);
      expect(replay.ack["code"]).toBe("GESTURE_SEQUENCE_REPLAY");

      // C4. Explicit forbidden action `approve_pc_only` -> 403 PC_ONLY_ACTION_REJECTED
      seq += 1;
      const forbiddenAct = await sendGestureAndAwaitAck({
        modality: "hand_pinch",
        cardId: "hud_escalate",
        requestedAction: "approve_pc_only",
        dwellMs: 320,
        confidence: 0.99,
        sequence: seq,
        clientTimestampMs: Date.now(),
      });
      expect(forbiddenAct.ack["ok"]).toBe(false);
      expect(forbiddenAct.ack["status"]).toBe(403);
      expect(forbiddenAct.ack["code"]).toBe(PC_ONLY_ACTION_REJECTED_CODE);

      // D. ALL high-impact & pcOnly cards MUST be refused fail-closed via gaze+pinch (`0` bypasses!)
      const hostileCards = [
        { title: "Run destructive shell", command: "shell: rm -rf /tmp/prod", pcOnly: false },
        { title: "Edit hosts file", command: "write_file /etc/hosts", pcOnly: false },
        { title: "Export SSH key", command: "export_ssh_key id_ed25519", pcOnly: false },
        { title: "Stripe wire transfer", command: "stripe_payment_transfer 999", pcOnly: false },
        { title: "Server pcOnly action", command: "harmless_label", pcOnly: true },
      ];
      for (const hc of hostileCards) {
        const queued = station.queueContinuityAction({
          title: hc.title,
          command: hc.command,
          pcOnly: hc.pcOnly,
          sourceEndpoint: "desktop",
        });
        seq += 1;
        const attempt = await sendGestureAndAwaitAck({
          modality: "hand_pinch",
          cardId: queued.actionId,
          requestedAction: "confirm_safe",
          dwellMs: 310,
          confidence: 0.98,
          sequence: seq,
          clientTimestampMs: Date.now(),
        });
        expect(attempt.ack["ok"], hc.command).toBe(false);
        expect(attempt.ack["status"], hc.command).toBe(403);
        expect(attempt.ack["code"], hc.command).toBe(PC_ONLY_ACTION_REJECTED_CODE);
        expect(station.continuityHub.getQueuedAction(queued.actionId)?.status, hc.command).toBe(
          "pending",
        );
      }

      // E. Live HTTPS POST /api/continuity/gesture parity over X25519MLKEM768 pinned TLS
      const safeHttpAction = station.queueContinuityAction({
        title: "Dim studio lamp",
        command: "lights: dim studio lamp",
        pcOnly: false,
        sourceEndpoint: "xr_hud",
      });
      seq += 1;
      const httpOk = await pinnedPqcHttpsJson(port, certSha256, "/api/continuity/gesture", {
        method: "POST",
        token,
        session,
        body: {
          endpoint: "xr_hud",
          gesture: {
            modality: "hand_pinch",
            cardId: safeHttpAction.actionId,
            requestedAction: "confirm_safe",
            dwellMs: 270,
            confidence: 0.94,
            sequence: seq,
            clientTimestampMs: Date.now(),
          },
        },
      });
      expect(httpOk.status).toBe(200);
      expect(httpOk.negotiatedGroup).toBe(PQC_TLS_HYBRID_GROUP);
      expect(httpOk.json["ok"]).toBe(true);
      expect(httpOk.json["approvedSafeCard"]).toBe(true);

      // Invalid/spoofed endpoint on POST /api/continuity/gesture MUST fail closed!
      seq += 1;
      const badEp = await pinnedPqcHttpsJson(port, certSha256, "/api/continuity/gesture", {
        method: "POST",
        token,
        session,
        body: {
          endpoint: "desktop",
          gesture: {
            modality: "head_nod_dismiss",
            cardId: "hud_spoof",
            requestedAction: "dismiss",
            dwellMs: 280,
            confidence: 0.95,
            sequence: seq,
            clientTimestampMs: Date.now(),
          },
        },
      });
      expect(badEp.status).toBe(403);

      const unknownEp = await pinnedPqcHttpsJson(port, certSha256, "/api/continuity/gesture", {
        method: "POST",
        token,
        session,
        body: {
          endpoint: "bogus_endpoint",
          gesture: {
            modality: "head_nod_dismiss",
            cardId: "hud_bogus",
            requestedAction: "dismiss",
            dwellMs: 280,
            confidence: 0.95,
            sequence: seq,
            clientTimestampMs: Date.now(),
          },
        },
      });
      expect(unknownEp.status).toBe(400);

      const hubSnap = station.continuityHub.snapshot();
      expect(hubSnap.ambientGestures.pcOnlyBlockedCount).toBeGreaterThanOrEqual(6);
      expect(hubSnap.ambientGestures.replayBlockedCount).toBeGreaterThanOrEqual(1);
      expect(hubSnap.ambientGestures.within300MsSla).toBe(true);

      xrWs.close();
      phoneWs.close();
    },
    testLimit(25_000),
  );

  it(
    "2. verifies zero-XR station-client-core isolation, xr-app ambient gesture wiring, and live JDK 17 compilation + Java/TS parity when JDK is installed",
    async () => {
      const coreDir = join(ROOT, "station-client-core");
      const xrDir = join(ROOT, "xr-app");

      // 1. station-client-core MUST stay strictly zero-XR
      const coreFiles = [
        join(coreDir, "build.gradle.kts"),
        join(coreDir, "src/main/java/app/astranavi/core/PinnedTls.java"),
        join(coreDir, "src/main/java/app/astranavi/core/TokenVault.java"),
        join(coreDir, "src/main/java/app/astranavi/core/PrivateMeshValidator.java"),
        join(coreDir, "src/main/java/app/astranavi/core/StationWireHelper.java"),
      ];
      for (const f of coreFiles) {
        const src = await readFile(f, "utf8");
        expect(src, f).not.toContain("androidx.xr");
      }

      // 2. xr-app Java & Kotlin sources wire ambient micro-gestures + fail-closed pcOnly guard + FLAG_SECURE
      const xrGuardSrc = await readFile(
        join(xrDir, "src/main/java/app/astranavi/xr/XrApprovalGuard.java"),
        "utf8",
      );
      expect(xrGuardSrc).toContain("evaluateAmbientGesture");
      expect(xrGuardSrc).toContain("MIN_AMBIENT_DWELL_MS = 250L");
      expect(xrGuardSrc).toContain("MIN_AMBIENT_CONFIDENCE = 0.75");
      expect(xrGuardSrc).toContain("MODALITY_EMG_PINCH");

      const xrClientSrc = await readFile(
        join(xrDir, "src/main/java/app/astranavi/xr/XrStationClient.java"),
        "utf8",
      );
      expect(xrClientSrc).toContain("submitAmbientGesture");
      expect(xrClientSrc).toContain("PATH_CONTINUITY_GESTURE");
      expect(xrClientSrc).toContain("XrApprovalGuard.evaluateAmbientGesture");

      const xrHostSrc = await readFile(
        join(xrDir, "src/main/kotlin/app/astranavi/xr/XrProjectedGlassesHost.kt"),
        "utf8",
      );
      expect(xrHostSrc).toContain("createAmbientGestureEvent");
      expect(xrHostSrc).toContain("onAmbientGesture");

      const xrActivitySrc = await readFile(
        join(xrDir, "src/main/kotlin/app/astranavi/xr/XrGlimmerHudActivity.kt"),
        "utf8",
      );
      expect(xrActivitySrc).toContain("FLAG_SECURE");
      expect(xrActivitySrc).toContain("XrStationClient.submitAmbientGesture");

      // 3. Compile & execute Java 17 parity test when host Android JDK + android-35 are present
      const xdgData = process.env["XDG_DATA_HOME"] ?? join(homedir(), ".local", "share");
      const toolDirs = [
        process.env["ASTRA_NAVI_ANDROID_TOOLS"],
        process.env["AI_CHAN_ANDROID_TOOLS"],
        join(xdgData, "astra-navi-android"),
        join(xdgData, "ai-chan-android"),
      ].filter((d): d is string => Boolean(d));
      const resolveAndroidJar = (d: string): string | null => {
        for (const api of ["android-36", "android-35"]) {
          const jar = join(d, "sdk", "platforms", api, "android.jar");
          if (existsSync(jar)) return jar;
        }
        return null;
      };
      const foundTools = toolDirs.find(
        (d) => existsSync(join(d, "jdk", "bin", "javac")) && resolveAndroidJar(d) !== null,
      );
      const androidJar = foundTools ? resolveAndroidJar(foundTools) : null;
      if (foundTools && androidJar) {
        const outDir = await mkdtemp(join(tmpdir(), "astra-v81-javac-"));
        activeDirs.push(outDir);
        const javac = join(foundTools, "jdk", "bin", "javac");
        const javaBin = join(foundTools, "jdk", "bin", "java");

        await execFileAsync(javac, [
          "--release",
          "17",
          "-Xlint:all",
          "-Werror",
          "-classpath",
          androidJar,
          "-d",
          outDir,
          join(coreDir, "src/main/java/app/astranavi/core/PrivateMeshValidator.java"),
          join(coreDir, "src/main/java/app/astranavi/core/PinnedTls.java"),
          join(coreDir, "src/main/java/app/astranavi/core/TokenVault.java"),
          join(coreDir, "src/main/java/app/astranavi/core/StationWireHelper.java"),
          join(xrDir, "src/main/java/app/astranavi/xr/XrApprovalGuard.java"),
          join(xrDir, "src/main/java/app/astranavi/xr/XrStationClient.java"),
        ]);

        const probePath = join(outDir, "XrV81AmbientProbe.java");
        await writeFile(
          probePath,
          [
            "import app.astranavi.xr.XrApprovalGuard;",
            "import app.astranavi.xr.XrStationClient;",
            "public class XrV81AmbientProbe {",
            "  public static void main(String[] args) {",
            '    XrApprovalGuard.Decision safe = XrApprovalGuard.evaluateAmbientGesture("hand_pinch", "confirm_safe", 280L, 0.94, "calendar_snooze_5m", "Snooze 5m", false);',
            '    if (!safe.allowedOnXr) throw new AssertionError("Expected safe pinch allowed");',
            '    XrApprovalGuard.Decision emg = XrApprovalGuard.evaluateAmbientGesture("emg_pinch", "dismiss", 260L, 0.90, "", "", false);',
            '    if (!emg.allowedOnXr) throw new AssertionError("Expected reserved emg_pinch allowed");',
            '    XrApprovalGuard.Decision lowDwell = XrApprovalGuard.evaluateAmbientGesture("hand_pinch", "dismiss", 120L, 0.95, "", "", false);',
            '    if (lowDwell.allowedOnXr || !"INSUFFICIENT_GAZE_DWELL".equals(lowDwell.code)) throw new AssertionError("Expected low dwell rejected");',
            '    XrApprovalGuard.Decision lowConf = XrApprovalGuard.evaluateAmbientGesture("hand_pinch", "dismiss", 280L, 0.50, "", "", false);',
            '    if (lowConf.allowedOnXr || !"LOW_GESTURE_CONFIDENCE".equals(lowConf.code)) throw new AssertionError("Expected low conf rejected");',
            '    XrApprovalGuard.Decision pcOnlyAct = XrApprovalGuard.evaluateAmbientGesture("hand_pinch", "approve_pc_only", 300L, 0.99, "safe", "safe", false);',
            '    if (pcOnlyAct.allowedOnXr || !"PC_ONLY_ACTION_REJECTED".equals(pcOnlyAct.code)) throw new AssertionError("Expected approve_pc_only rejected");',
            '    XrApprovalGuard.Decision shellCard = XrApprovalGuard.evaluateAmbientGesture("hand_pinch", "confirm_safe", 300L, 0.99, "shell: rm -rf /tmp", "Shell", false);',
            '    if (shellCard.allowedOnXr || !"PC_ONLY_ACTION_REJECTED".equals(shellCard.code)) throw new AssertionError("Expected shell confirm_safe rejected");',
            '    XrApprovalGuard.Decision serverPcOnly = XrApprovalGuard.evaluateAmbientGesture("hand_pinch", "confirm_safe", 300L, 0.99, "safe_cmd", "Safe", true);',
            '    if (serverPcOnly.allowedOnXr || !"PC_ONLY_ACTION_REJECTED".equals(serverPcOnly.code)) throw new AssertionError("Expected serverPcOnly rejected");',
            '    XrStationClient.AmbientGestureEvent ev = new XrStationClient.AmbientGestureEvent("hand_pinch", "card_java_1", "confirm_safe", 275L, 0.93, XrStationClient.nextGestureSequence(), 1766100000000L, "card_java_1");',
            "    System.out.println(XrStationClient.buildAmbientGesturePayloadJson(ev));",
            "  }",
            "}",
          ].join("\n"),
          "utf8",
        );
        const cpSep = process.platform === "win32" ? ";" : ":";
        await execFileAsync(javac, [
          "--release",
          "17",
          "-classpath",
          `${outDir}${cpSep}${androidJar}`,
          "-d",
          outDir,
          probePath,
        ]);
        const { stdout } = await execFileAsync(javaBin, [
          "-classpath",
          `${outDir}${cpSep}${androidJar}`,
          "XrV81AmbientProbe",
        ]);
        const parsedWire = JSON.parse(stdout.trim()) as {
          endpoint: string;
          gesture: Record<string, unknown>;
        };
        expect(parsedWire.endpoint).toBe("xr_hud");
        const validated = AmbientMicroGestureEventSchema.safeParse(parsedWire.gesture);
        expect(validated.success).toBe(true);
      }
    },
    testLimit(20_000),
  );

  it(
    "3. proves live encrypted node:sqlite 3D object memory (Default-OFF, volatile frame zeroization, raw-media refusal, Game-Mode pause, 0 plaintext bytes, restart durability, and 7-surface erasure)",
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "astra-v81-spatial-"));
      activeDirs.push(dataDir);
      const keyring = memoryKeyring();
      const enc = new EncryptedStore({
        dataDir,
        keyring,
        secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      });

      let fakeNow = Date.now();
      const store = new SpatialObjectMemoryStore({
        dataDir,
        encryptedStore: enc,
        nowMs: () => fakeNow,
      });

      // A. Default-OFF: refuses writes & volatile keyframe ingestion AND writes 0 files to disk!
      expect(store.isEnabled).toBe(false);
      await expect(
        store.upsertObject({
          objectLabel: "coffee_mug",
          roomZone: "studio_desk",
          bbox: { minX: 0, minY: 0, minZ: 0, maxX: 0.1, maxY: 0.15, maxZ: 0.1 },
          confidence: 0.91,
        }),
      ).rejects.toMatchObject({ code: SPATIAL_MEMORY_DISABLED_CODE });

      const disabledFrame = Buffer.from("RAW_CAMERA_FRAME_SECRET_BYTES_1234567890", "utf8");
      await expect(
        store.ingestVolatileKeyframe(disabledFrame, () => []),
      ).rejects.toMatchObject({ code: SPATIAL_MEMORY_DISABLED_CODE });
      // Even on Default-OFF rejection, volatile keyframe buffer MUST be 100% zeroized!
      expect(disabledFrame.every((b) => b === 0)).toBe(true);
      expect(existsSync(join(dataDir, SPATIAL_OBJECT_MEMORY_SEALED_FILE))).toBe(false);

      // B. Enable opt-in 3D spatial memory -> ingest volatile keyframe & verify 100% buffer zeroization!
      store.setEnabled(true);
      const CANARY_LABEL_A = "CANARY_CERAMIC_MUG_ALPHA_9182";
      const CANARY_ZONE_A = "CANARY_ZONE_STUDIO_DESK_4471";
      const CANARY_LABEL_B = "CANARY_HEADPHONES_BETA_6632";
      const CANARY_ZONE_B = "CANARY_ZONE_LIVING_ROOM_5590";

      const liveFrame = Buffer.alloc(4_096, 0x5a);
      Buffer.from("RAW_PIXEL_CANARY_MUST_BE_ZEROIZED").copy(liveFrame, 128);
      const ingestRes = await store.ingestVolatileKeyframe(liveFrame, (frame) => {
        expect(frame.byteLength).toBe(4_096);
        expect(frame[0]).toBe(0x5a);
        return [
          {
            id: "obj_mug_1",
            objectLabel: CANARY_LABEL_A,
            roomZone: CANARY_ZONE_A,
            bbox: { minX: 0.12, minY: 0.74, minZ: -0.4, maxX: 0.22, maxY: 0.85, maxZ: -0.3 },
            confidence: 0.96,
            provenanceClass: "passive_os_event",
          },
          {
            id: "obj_headphones_2",
            objectLabel: CANARY_LABEL_B,
            roomZone: CANARY_ZONE_B,
            bbox: { minX: 1.1, minY: 0.5, minZ: -1.2, maxX: 1.35, maxY: 0.75, maxZ: -0.95 },
            confidence: 0.89,
            provenanceClass: "passive_os_event",
          },
        ];
      });
      expect(ingestRes.ok).toBe(true);
      expect(ingestRes.paused).toBe(false);
      expect(ingestRes.storedObjects).toHaveLength(2);
      expect(ingestRes.zeroizedBytes).toBe(4_096);
      // Every byte of volatile keyframe MUST be zeroed!
      expect(liveFrame.every((b) => b === 0)).toBe(true);

      // Volatile keyframe MUST also zeroize even when extractor throws!
      const throwingFrame = Buffer.alloc(1_024, 0xab);
      await expect(
        store.ingestVolatileKeyframe(throwingFrame, () => {
          throw new Error("extractor crashed");
        }),
      ).rejects.toThrow("extractor crashed");
      expect(throwingFrame.every((b) => b === 0)).toBe(true);

      // C. Hardcoded Zero-Raw-Video-Retention rejects ALL raw image/video/base64 payloads!
      const rawMediaAttacks: Record<string, unknown>[] = [
        {
          objectLabel: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
          roomZone: "desk",
          bbox: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
          confidence: 0.9,
        },
        {
          objectLabel: "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgK",
          roomZone: "desk",
          bbox: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
          confidence: 0.9,
        },
        {
          objectLabel: "mug",
          roomZone: "desk",
          bbox: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
          confidence: 0.9,
          rawFrame: new Uint8Array([1, 2, 3, 4]),
        },
        {
          objectLabel: "mug",
          roomZone: "desk",
          bbox: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
          confidence: 0.9,
          imageBase64: "AAAA",
        },
        {
          objectLabel: "d\u200bata:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
          roomZone: "desk",
          bbox: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
          confidence: 0.9,
        },
        {
          objectLabel: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>",
          roomZone: "desk",
          bbox: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
          confidence: 0.9,
        },
        {
          objectLabel: "data:application/octet-stream;base64,SGVsbG8=",
          roomZone: "desk",
          bbox: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
          confidence: 0.9,
        },
        {
          objectLabel: "data:application/octet-stream,rawbytes",
          roomZone: "desk",
          bbox: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
          confidence: 0.9,
        },
        {
          objectLabel: "data:;base64,SGVsbG8=",
          roomZone: "desk",
          bbox: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
          confidence: 0.9,
        },
        {
          objectLabel: "data:;charset=utf-8;base64,SGVsbG8=",
          roomZone: "desk",
          bbox: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
          confidence: 0.9,
        },
        {
          objectLabel: "mug",
          roomZone: "desk",
          bbox: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
          confidence: 0.9,
          nested: { hiddenPixels: new Uint16Array([1, 2, 3]) },
        },
      ];
      for (const bad of rawMediaAttacks) {
        await expect(store.upsertObject(bad)).rejects.toThrow(SpatialObjectMemoryError);
        await expect(store.upsertObject(bad)).rejects.toMatchObject({
          code: SPATIAL_RAW_MEDIA_FORBIDDEN_CODE,
        });
      }

      // D. Game-Mode Hard Pause: 0 captures, 0 extractor runs, 0 DB writes, frame still zeroized!
      store.setGameModeActive(true);
      expect(store.isGameModePaused).toBe(true);
      await expect(
        store.upsertObject({
          objectLabel: "should_not_write",
          roomZone: "desk",
          bbox: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
          confidence: 0.9,
        }),
      ).rejects.toMatchObject({ code: SPATIAL_GAME_MODE_PAUSED_CODE });

      let extractorCalledDuringGame = 0;
      const gameFrame = Buffer.alloc(512, 0x77);
      const pausedRes = await store.ingestVolatileKeyframe(gameFrame, () => {
        extractorCalledDuringGame += 1;
        return [];
      });
      expect(pausedRes.ok).toBe(false);
      expect(pausedRes.paused).toBe(true);
      expect(extractorCalledDuringGame).toBe(0);
      expect(gameFrame.every((b) => b === 0)).toBe(true);
      store.setGameModeActive(false);

      // E. 0 plaintext canary bytes on disk + ONLY encrypted .enc file (0 unencrypted .db/.wal/.shm files!)
      const diskFiles = listFiles(dataDir);
      expect(diskFiles).toContain(SPATIAL_OBJECT_MEMORY_SEALED_FILE);
      expect(diskFiles.filter((f) => f.endsWith(".db") || f.endsWith("-wal") || f.endsWith("-shm"))).toEqual([]);

      const needles = textNeedles([
        CANARY_LABEL_A,
        CANARY_ZONE_A,
        CANARY_LABEL_B,
        CANARY_ZONE_B,
        "RAW_PIXEL_CANARY_MUST_BE_ZEROIZED",
        "spatial_objects",
        "SQLite format 3",
      ]);
      expect(findCanaries(dataDir, needles)).toEqual([]);

      // F. Restart durability: close & re-open brand-new store instance -> exact 3D records restored!
      store.close();
      const reloaded = new SpatialObjectMemoryStore({
        dataDir,
        encryptedStore: enc,
        enabled: true,
        nowMs: () => fakeNow,
      });
      const restoredAll = await reloaded.listObjects();
      expect(restoredAll).toHaveLength(2);
      const restoredMug = restoredAll.find((r) => r.id === "obj_mug_1");
      expect(restoredMug?.objectLabel).toBe(CANARY_LABEL_A);
      expect(restoredMug?.roomZone).toBe(CANARY_ZONE_A);
      expect(restoredMug?.bbox).toEqual({
        minX: 0.12,
        minY: 0.74,
        minZ: -0.4,
        maxX: 0.22,
        maxY: 0.85,
        maxZ: -0.3,
      });

      // G. Full 7-Surface Erasure Cascade: forget-by-label, forget-by-room-zone, time-window forget, and wipeAll!
      const CANARY_LABEL_C = "CANARY_NOTEBOOK_GAMMA_3319";
      const CANARY_LABEL_D = "CANARY_LAMP_DELTA_7741";
      await reloaded.upsertObject({
        id: "obj_notebook_3",
        objectLabel: CANARY_LABEL_C,
        roomZone: "office_shelf",
        bbox: { minX: 0.4, minY: 1.0, minZ: -0.5, maxX: 0.6, maxY: 1.05, maxZ: -0.3 },
        confidence: 0.91,
        lastSeenTs: fakeNow - 2_000,
      });
      await reloaded.upsertObject({
        id: "obj_lamp_4",
        objectLabel: CANARY_LABEL_D,
        roomZone: "office_shelf",
        bbox: { minX: 0.8, minY: 1.1, minZ: -0.5, maxX: 1.0, maxY: 1.5, maxZ: -0.3 },
        confidence: 0.93,
        lastSeenTs: fakeNow - 60_000,
      });

      const receiptStore = new ErasureReceiptStore({ encryptedStore: enc });

      // G1. Forget by label
      const labelCascade = await executeCryptographicErasure({
        spatialObjectLabels: [CANARY_LABEL_C],
        reason: "Forget canary notebook by label",
        requestedBy: "owner",
        surfaces: {
          spatialObjectMemory: reloaded,
          receiptStore,
          dataDir,
        },
      });
      expect(verifyErasureCascadeReceipt(labelCascade.receipt)).toBe(true);
      expect(labelCascade.receipt.surfaces.spatialObjectMemory?.purgedRows).toBe(1);
      expect(labelCascade.receipt.surfaces.spatialObjectMemory?.vacuumed).toBe(true);
      const labelAudit = await auditErasureCanaryResiduals({
        canaries: [{ id: "c_label_c", token: CANARY_LABEL_C }],
        rawFilesToScan: [
          { surface: "spatial_enc", path: join(dataDir, SPATIAL_OBJECT_MEMORY_SEALED_FILE) },
        ],
        spatialObjectMemory: reloaded,
        receiptStore,
      });
      expect(labelAudit.passed).toBe(true);
      expect(labelAudit.leakedCanaries).toBe(0);

      // G2. Forget by time window (targets obj_lamp_4 at fakeNow - 60_000 only)
      const timeCascade = await executeCryptographicErasure({
        spatialSinceMs: fakeNow - 90_000,
        spatialUntilMs: fakeNow - 30_000,
        reason: "Forget spatial objects in 30s-90s window",
        requestedBy: "owner",
        surfaces: {
          spatialObjectMemory: reloaded,
          receiptStore,
          dataDir,
        },
      });
      expect(verifyErasureCascadeReceipt(timeCascade.receipt)).toBe(true);
      expect(timeCascade.receipt.surfaces.spatialObjectMemory?.purgedRows).toBe(1);
      const timeAudit = await auditErasureCanaryResiduals({
        canaries: [{ id: "c_label_d", token: CANARY_LABEL_D }],
        rawFilesToScan: [
          { surface: "spatial_enc", path: join(dataDir, SPATIAL_OBJECT_MEMORY_SEALED_FILE) },
        ],
        spatialObjectMemory: reloaded,
        receiptStore,
      });
      expect(timeAudit.passed).toBe(true);
      expect(timeAudit.leakedCanaries).toBe(0);

      // G3. Forget by room zone (purges CANARY_A while keeping CANARY_B)
      const zoneCascade = await executeCryptographicErasure({
        spatialRoomZones: [CANARY_ZONE_A],
        reason: "Forget studio desk spatial objects",
        requestedBy: "owner",
        surfaces: {
          spatialObjectMemory: reloaded,
          receiptStore,
          dataDir,
        },
      });
      expect(verifyErasureCascadeReceipt(zoneCascade.receipt)).toBe(true);
      expect(zoneCascade.receipt.surfaces.spatialObjectMemory?.executed).toBe(true);
      expect(zoneCascade.receipt.surfaces.spatialObjectMemory?.purgedRows).toBe(1);
      expect(zoneCascade.receipt.surfaces.spatialObjectMemory?.vacuumed).toBe(true);
      expect(zoneCascade.receipt.surfaces.spatialObjectMemory?.resealed).toBe(true);

      const zoneAudit = await auditErasureCanaryResiduals({
        canaries: [
          { id: "c_label_a", token: CANARY_LABEL_A },
          { id: "c_zone_a", token: CANARY_ZONE_A },
        ],
        rawFilesToScan: [
          { surface: "spatial_enc", path: join(dataDir, SPATIAL_OBJECT_MEMORY_SEALED_FILE) },
        ],
        spatialObjectMemory: reloaded,
        receiptStore,
      });
      expect(zoneAudit.passed).toBe(true);
      expect(zoneAudit.leakedCanaries).toBe(0);
      // Unrelated room zone object survived cleanly
      expect((await reloaded.listObjects()).map((o) => o.id)).toEqual(["obj_headphones_2"]);

      // Also verify decrypted serialized SQLite binary itself contains ZERO traces of CANARY_A after VACUUM!
      const rawDecryptedAfterZone = await enc.readEncrypted(SPATIAL_OBJECT_MEMORY_SEALED_FILE);
      expect(rawDecryptedAfterZone.includes(Buffer.from(CANARY_LABEL_A, "utf8"))).toBe(false);
      expect(rawDecryptedAfterZone.includes(Buffer.from(CANARY_ZONE_A, "utf8"))).toBe(false);
      rawDecryptedAfterZone.fill(0);

      // Full wipe via 7-surface erasure cascade
      const wipeCascade = await executeCryptographicErasure({
        compartmentId: SPATIAL_MEMORY_COMPARTMENT_ID,
        wipeSpatialMemory: true,
        reason: "Full wipe of 3D spatial object memory",
        requestedBy: "owner",
        surfaces: {
          spatialObjectMemory: reloaded,
          receiptStore,
          dataDir,
        },
      });
      expect(verifyErasureCascadeReceipt(wipeCascade.receipt)).toBe(true);
      expect(wipeCascade.receipt.surfaces.spatialObjectMemory?.purgedRows).toBe(1);
      expect(wipeCascade.receipt.surfaces.spatialObjectMemory?.residualRows).toBe(0);

      const fullAudit = await auditErasureCanaryResiduals({
        canaries: [
          { id: "c_label_a", token: CANARY_LABEL_A },
          { id: "c_zone_a", token: CANARY_ZONE_A },
          { id: "c_label_b", token: CANARY_LABEL_B },
          { id: "c_zone_b", token: CANARY_ZONE_B },
        ],
        rawFilesToScan: [
          { surface: "spatial_enc", path: join(dataDir, SPATIAL_OBJECT_MEMORY_SEALED_FILE) },
        ],
        spatialObjectMemory: reloaded,
        receiptStore,
      });
      expect(fullAudit.passed).toBe(true);
      expect(fullAudit.leakedCanaries).toBe(0);

      // Deterministic retention pruning test
      await reloaded.upsertObject({
        id: "obj_old",
        objectLabel: "old_notebook",
        roomZone: "office",
        bbox: { minX: 0, minY: 0, minZ: 0, maxX: 0.2, maxY: 0.05, maxZ: 0.3 },
        confidence: 0.9,
        lastSeenTs: fakeNow - 20 * 24 * 60 * 60 * 1_000,
      });
      // Immediately pruned by retention check during upsert (14d default), so 0 expired rows remain!
      expect(await reloaded.listObjects()).toHaveLength(0);

      fakeNow += 30 * 24 * 60 * 60 * 1_000;
      const pruneRes = await reloaded.pruneExpired(fakeNow);
      expect(pruneRes.purgedRows).toBe(0);

      reloaded.close();
    },
    testLimit(20_000),
  );

  it(
    "4. verifies Settings IPC window/vault-lock guards, redaction, and live AstraDaemon spatialMemory & xrAmbientGestures RPCs",
    async () => {
      const tmpDir = await mkdtemp(join(tmpdir(), "astra-v81-ipc-"));
      activeDirs.push(tmpDir);
      const dataDir = join(tmpDir, "data");
      const workspaceDir = join(tmpDir, "workspace");

      // A. Main IPC guards & vault-lock redaction
      const { registerVrmXrContinuityIpc, VRM_XR_CONTINUITY_IPC_CHANNELS } = await import(
        "../src/main/settingsHandlers/vrmXrContinuityIpc.ts"
      );
      const config = new ConfigStore(join(tmpDir, "config.json"));
      await config.load();
      const enc = new EncryptedStore({
        dataDir,
        keyring: memoryKeyring(),
        secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      });
      const spatialStore = new SpatialObjectMemoryStore({
        dataDir,
        encryptedStore: enc,
        enabled: true,
      });
      await spatialStore.upsertObject({
        objectLabel: "SECRET_DESK_TROPHY_99",
        roomZone: "SECRET_OFFICE_ZONE",
        bbox: { minX: 0, minY: 0, minZ: 0, maxX: 0.2, maxY: 0.3, maxZ: 0.2 },
        confidence: 0.95,
      });

      const gestureBus = new XrAmbientGestureBus();
      const trustedSender = { id: 77 };
      let locked = true;

      registerVrmXrContinuityIpc({
        config,
        assertSettingsWindow: (ev) => {
          if (ev.sender !== trustedSender) throw new Error("Untrusted window");
        },
        assertDataUnlocked: (label) => {
          if (locked) throw new Error(`Vault locked while ${label}`);
        },
        isDataLocked: () => locked,
        getDataDir: () => dataDir,
        getEncryptedStore: () => enc,
        fallbackLedger: new FourDeviceLeaseLedger(),
        fallbackSpatialStore: spatialStore,
        fallbackGestureBus: gestureBus,
      });

      // Untrusted sender rejected
      const listHandler = ipcHandlers.get(VRM_XR_CONTINUITY_IPC_CHANNELS.spatialList);
      await expect(listHandler?.({ sender: { id: 1 } }, {})).rejects.toThrow("Untrusted window");

      // Vault-locked status & list MUST redact spatial objects & room zones
      const statusHandler = ipcHandlers.get(VRM_XR_CONTINUITY_IPC_CHANNELS.status);
      const lockedStatus = (await statusHandler?.({ sender: trustedSender })) as {
        vaultLocked: boolean;
        spatialMemory: { objectCount: number; roomZones: unknown[] };
      };
      expect(lockedStatus.vaultLocked).toBe(true);
      expect(lockedStatus.spatialMemory.objectCount).toBe(0);
      expect(lockedStatus.spatialMemory.roomZones).toEqual([]);

      const lockedList = (await listHandler?.({ sender: trustedSender }, {})) as {
        vaultLocked: boolean;
        objects: unknown[];
      };
      expect(lockedList.vaultLocked).toBe(true);
      expect(lockedList.objects).toEqual([]);

      // Mutating IPCs rejected when vault locked
      const upsertHandler = ipcHandlers.get(VRM_XR_CONTINUITY_IPC_CHANNELS.spatialUpsert);
      const eraseHandler = ipcHandlers.get(VRM_XR_CONTINUITY_IPC_CHANNELS.spatialErase);
      const configureHandler = ipcHandlers.get(VRM_XR_CONTINUITY_IPC_CHANNELS.configure);
      await expect(upsertHandler?.({ sender: trustedSender }, {})).rejects.toThrow(/Vault locked/);
      await expect(eraseHandler?.({ sender: trustedSender }, {})).rejects.toThrow(/Vault locked/);
      await expect(
        configureHandler?.({ sender: trustedSender }, { xrAmbientMinDwellMs: 320 }),
      ).rejects.toThrow(/Vault locked/);

      // Unlock -> configure real XR gesture thresholds and verify live bus enforces them!
      locked = false;
      const cfgThresholds = (await configureHandler?.(
        { sender: trustedSender },
        { xrAmbientMinDwellMs: 320, xrAmbientMinConfidence: 0.85 },
      )) as { ok: boolean; status: { xrAmbientGestures: { minDwellMs: number; minConfidence: number } } };
      expect(cfgThresholds.ok).toBe(true);
      expect(cfgThresholds.status.xrAmbientGestures.minDwellMs).toBe(320);
      expect(cfgThresholds.status.xrAmbientGestures.minConfidence).toBe(0.85);

      const lowDwell = gestureBus.processGesture({
        deviceId: "xr_headset_1",
        isOwner: true,
        event: {
          modality: "hand_pinch",
          cardId: "card_threshold",
          requestedAction: "confirm_safe",
          dwellMs: 280,
          confidence: 0.95,
          sequence: 1,
          clientTimestampMs: Date.now(),
          gazeTargetCardId: "card_threshold",
        },
        targetCard: {
          cardId: "card_threshold",
          kind: "queued_action",
          title: "Snooze reminder",
          command: "calendar_snooze_5m",
          pcOnly: false,
        },
      });
      expect(lowDwell.ok).toBe(false);
      expect(lowDwell.code).toBe("INSUFFICIENT_GAZE_DWELL");

      const safeGest = gestureBus.processGesture({
        deviceId: "xr_headset_1",
        isOwner: true,
        event: {
          modality: "hand_pinch",
          cardId: "card_threshold",
          requestedAction: "confirm_safe",
          dwellMs: 340,
          confidence: 0.95,
          sequence: 2,
          clientTimestampMs: Date.now(),
          gazeTargetCardId: "card_threshold",
        },
        targetCard: {
          cardId: "card_threshold",
          kind: "queued_action",
          title: "Snooze reminder",
          command: "calendar_snooze_5m",
          pcOnly: false,
        },
      });
      expect(safeGest.ok).toBe(true);

      const badGest = gestureBus.processGesture({
        deviceId: "xr_headset_1",
        isOwner: true,
        event: {
          modality: "hand_pinch",
          cardId: "card_pconly",
          requestedAction: "confirm_safe",
          dwellMs: 340,
          confidence: 0.97,
          sequence: 3,
          clientTimestampMs: Date.now(),
          gazeTargetCardId: "card_pconly",
        },
        targetCard: {
          cardId: "card_pconly",
          kind: "approval_card",
          title: "Shell command",
          command: "shell: rm -rf /tmp",
          pcOnly: true,
        },
      });
      expect(badGest.ok).toBe(false);
      expect(badGest.code).toBe(PC_ONLY_ACTION_REJECTED_CODE);

      spatialStore.close();

      // B. Real AstraDaemon wires spatialMemory.* & xrAmbientGestures.* RPCs cleanly with 0 cold-boot writes
      const daemonData = join(tmpDir, "daemon-data");
      const daemon = new AstraDaemon({
        dataDirOverride: daemonData,
        workspaceDirOverride: workspaceDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: "v81-daemon-test-passphrase",
      });
      activeDaemons.push(daemon);
      await daemon.start();

      expect(existsSync(join(daemonData, SPATIAL_OBJECT_MEMORY_SEALED_FILE))).toBe(false);
      const noEvents = { emitEvent: () => undefined };
      const spStatus = (await daemon.getRegisteredRpcHandler("spatialMemory.status")?.(
        {},
        noEvents,
      )) as { spatialMemory: { enabled: boolean; defaultOff: boolean; zeroRawVideoRetention: boolean } };
      expect(spStatus.spatialMemory.enabled).toBe(false);
      expect(spStatus.spatialMemory.defaultOff).toBe(true);
      expect(spStatus.spatialMemory.zeroRawVideoRetention).toBe(true);
      expect(existsSync(join(daemonData, SPATIAL_OBJECT_MEMORY_SEALED_FILE))).toBe(false);
    },
    testLimit(25_000),
  );
});
