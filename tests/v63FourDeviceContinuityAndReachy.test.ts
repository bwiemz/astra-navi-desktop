import { EventEmitter } from "node:events";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testLimit } from "./helpers/testLimit.ts";
import { AttentionArbiter } from "../src/core/attention.ts";
import {
  CONTINUITY_ENDPOINTS,
  FourDeviceLeaseLedger,
  type ContinuityEndpoint,
  type NotificationLeaseEvent,
} from "../src/core/continuity.ts";
import {
  ApprovalDesk,
  hashApprovalCommand,
  mintCrossDeviceApprovalToken,
  type ApprovalCard,
} from "../src/core/missionApproval.ts";
import { Station, type PairedDevice } from "../src/core/station.ts";
import {
  CONTINUITY_STREAM_PATH,
  CONTINUITY_WS_PROTOCOL,
  DESKTOP_ENDPOINT_LOCAL_ONLY_CODE,
  PC_ONLY_ACTION_REJECTED_CODE,
} from "../src/core/stationContinuityWs.ts";
import { encodeWsFrame, WsFrameDecoder } from "../src/core/stationVoiceStream.ts";
import { bindPowerMonitorContinuityHandoff } from "../src/main/bootstrap/desktopLifecycleHelpers.ts";

// Mock Electron only for the IPC handler unit test block below.
type IpcHandler = (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>;
const registeredIpcHandlers = new Map<string, IpcHandler>();

vi.mock("electron", () => ({
  app: {
    getAppPath: () => process.cwd(),
  },
  dialog: { showMessageBox: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => {
      registeredIpcHandlers.set(channel, handler);
    },
  },
}));

vi.mock("../src/core/mdns.ts", () => ({
  startMdnsAdvertiser: () => Promise.resolve({ close: () => Promise.resolve() }),
}));

import {
  CONTINUITY_REACHY_IPC_CHANNELS,
  registerContinuityReachyIpc,
} from "../src/main/settingsHandlers/continuityReachyIpc.ts";

const PASSWORD = "correct-horse-battery-staple-v63";
const tempDirs: string[] = [];
const activeStations: Station[] = [];
const activeSockets: TLSSocket[] = [];

afterEach(async () => {
  registeredIpcHandlers.clear();
  while (activeSockets.length > 0) {
    const s = activeSockets.pop();
    try {
      s?.destroy();
    } catch {
      // ignore
    }
  }
  while (activeStations.length > 0) {
    await activeStations.pop()?.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function stationHttpCall(
  port: number,
  path: string,
  opts: { method?: string; token?: string; session?: string; body?: unknown } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: opts.method ?? "GET",
        rejectUnauthorized: false,
        agent: false,
        headers: {
          ...(payload !== undefined
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload, "utf8"),
              }
            : {}),
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
          ...(opts.session ? { "X-Session": opts.session } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            // non-json
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

interface ContinuityWsClientHandle {
  readonly endpoint: ContinuityEndpoint;
  readonly received: Array<{ msg: Record<string, unknown>; receivedAtMs: number }>;
  sendJson(body: Record<string, unknown>): void;
  waitFor(
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<{ msg: Record<string, unknown>; receivedAtMs: number }>;
  close(): void;
}

async function connectContinuityWsClient(opts: {
  port: number;
  token: string;
  session: string;
  endpoint: ContinuityEndpoint;
  roomId?: string;
  satelliteId?: string;
}): Promise<ContinuityWsClientHandle> {
  const wsKey = randomBytes(16).toString("base64");
  const received: Array<{ msg: Record<string, unknown>; receivedAtMs: number }> = [];
  const waiters: Array<{
    predicate: (msg: Record<string, unknown>) => boolean;
    resolve: (entry: { msg: Record<string, unknown>; receivedAtMs: number }) => void;
  }> = [];
  const decoder = new WsFrameDecoder({ requireMasked: false });

  const socket = await new Promise<TLSSocket>((resolve, reject) => {
    const tlsSock = tlsConnect(
      {
        host: "127.0.0.1",
        port: opts.port,
        rejectUnauthorized: false,
      },
      () => {
        const lines = [
          `GET ${CONTINUITY_STREAM_PATH} HTTP/1.1`,
          `Host: 127.0.0.1:${opts.port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${wsKey}`,
          "Sec-WebSocket-Version: 13",
          `Sec-WebSocket-Protocol: ${CONTINUITY_WS_PROTOCOL}`,
          `Authorization: Bearer ${opts.token}`,
          `X-Session: ${opts.session}`,
          `X-Astra-Endpoint: ${opts.endpoint}`,
          ...(opts.roomId ? [`X-Astra-Room: ${opts.roomId}`] : []),
          ...(opts.satelliteId ? [`X-Astra-Satellite: ${opts.satelliteId}`] : []),
          "",
          "",
        ];
        tlsSock.write(lines.join("\r\n"));
      },
    );
    activeSockets.push(tlsSock);

    let headerBuf = Buffer.alloc(0);
    let upgraded = false;

    const processFrames = (buf: Buffer): void => {
      const { messages } = decoder.push(buf);
      for (const frame of messages) {
        if (frame.opcode !== 0x1) continue;
        try {
          const parsed = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
          const entry = { msg: parsed, receivedAtMs: performance.now() };
          received.push(entry);
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            const w = waiters[i];
            if (w && w.predicate(parsed)) {
              waiters.splice(i, 1);
              w.resolve(entry);
            }
          }
        } catch {
          // ignore
        }
      }
    };

    const onData = (chunk: Buffer): void => {
      if (upgraded) {
        processFrames(chunk);
        return;
      }
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const sep = headerBuf.indexOf("\r\n\r\n");
      if (sep === -1) return;
      const headStr = headerBuf.subarray(0, sep).toString("utf8");
      if (!headStr.startsWith("HTTP/1.1 101")) {
        reject(new Error(`WS upgrade failed: ${headStr}`));
        return;
      }
      upgraded = true;
      const remainder = headerBuf.subarray(sep + 4);
      if (remainder.length > 0) processFrames(remainder);
      resolve(tlsSock);
    };

    tlsSock.on("data", onData);
    tlsSock.once("error", reject);
  });

  const handle: ContinuityWsClientHandle = {
    endpoint: opts.endpoint,
    received,
    sendJson(body: Record<string, unknown>): void {
      const payload = Buffer.from(JSON.stringify(body), "utf8");
      socket.write(encodeWsFrame(0x1, payload, { mask: true }));
    },
    waitFor(predicate, timeoutMs = 4_000) {
      const existing = received.find((e) => predicate(e.msg));
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for WS frame on ${opts.endpoint}`));
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: (entry) => {
            clearTimeout(timer);
            resolve(entry);
          },
        });
      });
    },
    close() {
      socket.destroy();
    },
  };

  await handle.waitFor((m) => m["type"] === "hello");
  return handle;
}

async function startLiveStation(options?: {
  now?: () => number;
  approvals?: {
    cards(): ApprovalCard[];
    allCards(): ApprovalCard[];
    answer(id: string, allow: boolean, by: PairedDevice): boolean;
  };
}): Promise<{
  station: Station;
  port: number;
  deviceId: string;
  token: string;
  session: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), "astra-v63-station-"));
  tempDirs.push(dir);
  const port = await pickFreePort();
  const station = new Station({
    dir,
    port,
    mdns: false,
    onSay: () => true,
    onStop: () => undefined,
    ...(options?.now ? { now: options.now } : {}),
    ...(options?.approvals ? { approvals: options.approvals } : {}),
  });
  activeStations.push(station);
  await station.start();
  await station.setAccount("captain", PASSWORD);
  const { code } = station.beginPairing();
  const paired = await stationHttpCall(port, "/pair", {
    method: "POST",
    body: { code, name: "Captain Pixel & Watch" },
  });
  expect(paired.status).toBe(200);
  const token = String(paired.json["token"] ?? "");
  const deviceId = String((paired.json["device"] as { id?: string } | undefined)?.id ?? "");
  const signedIn = await stationHttpCall(port, "/sign-in", {
    method: "POST",
    token,
    body: { username: "captain", password: PASSWORD },
  });
  expect(signedIn.status).toBe(200);
  const session = String(signedIn.json["session"] ?? "");
  return { station, port, deviceId, token, session };
}

describe("Phase v6.3 Track 2: 4-Device Continuity Lease Ledger, Station TLS/WS Approvals, powerMonitor & Reachy Mini UI", () => {
  it("runs 25 live 4-endpoint presence transitions (Desktop + TLS/WS Phone + Watch + Room Voice PE) with 0 duplicate alerts and < 500 ms Watch dismissal sync", async () => {
    const { station, port, token, session } = await startLiveStation();

    // Connect 3 live TLS WebSocket clients (Phone, Watch, Room Voice PE) + Desktop subscriber
    const phoneWs = await connectContinuityWsClient({
      port,
      token,
      session,
      endpoint: "phone",
    });
    const watchWs = await connectContinuityWsClient({
      port,
      token,
      session,
      endpoint: "watch",
    });
    const roomWs = await connectContinuityWsClient({
      port,
      token,
      session,
      endpoint: "room_voice_pe",
      roomId: "kitchen",
      satelliteId: "voice-pe-kitchen",
    });

    const desktopDeliveries: Array<{ notificationId: string; receivedAtMs: number }> = [];
    const desktopDismissals: Array<{ notificationId: string; receivedAtMs: number }> = [];
    station.leaseLedger.subscribe((ev: NotificationLeaseEvent) => {
      if (ev.type === "lease_issued" && ev.lease.targetEndpoint === "desktop") {
        desktopDeliveries.push({
          notificationId: ev.lease.notificationId,
          receivedAtMs: performance.now(),
        });
      }
      if (ev.type === "notification_dismissed" && ev.targetEndpoints.includes("desktop")) {
        desktopDismissals.push({
          notificationId: ev.notificationId,
          receivedAtMs: performance.now(),
        });
      }
    });

    // 25 explicit presence transitions cycling across all 4 endpoints + priority tie-breaks
    const sequence: Array<{
      desktop: { active: boolean; screenLocked: boolean; idleSeconds: number };
      phone: { active: boolean; unlocked: boolean };
      watch: { active: boolean; wristOn: boolean };
      room: { active: boolean; roomId: string; satelliteId: string };
      expected: ContinuityEndpoint;
    }> = [
      // 1-4: Full 4-endpoint tour
      { desktop: { active: true, screenLocked: false, idleSeconds: 0 }, phone: { active: true, unlocked: true }, watch: { active: true, wristOn: true }, room: { active: true, roomId: "kitchen", satelliteId: "voice-pe-kitchen" }, expected: "desktop" },
      { desktop: { active: false, screenLocked: true, idleSeconds: 400 }, phone: { active: true, unlocked: true }, watch: { active: true, wristOn: true }, room: { active: true, roomId: "kitchen", satelliteId: "voice-pe-kitchen" }, expected: "phone" },
      { desktop: { active: false, screenLocked: true, idleSeconds: 400 }, phone: { active: true, unlocked: false }, watch: { active: true, wristOn: true }, room: { active: true, roomId: "kitchen", satelliteId: "voice-pe-kitchen" }, expected: "watch" },
      { desktop: { active: false, screenLocked: true, idleSeconds: 400 }, phone: { active: true, unlocked: false }, watch: { active: false, wristOn: false }, room: { active: true, roomId: "kitchen", satelliteId: "voice-pe-kitchen" }, expected: "room_voice_pe" },
    ];
    // Expand deterministically to 25 transitions covering every pair of endpoints!
    const targets: ContinuityEndpoint[] = [
      "desktop", "watch", "phone", "room_voice_pe", "desktop",
      "room_voice_pe", "watch", "desktop", "phone", "watch",
      "room_voice_pe", "phone", "desktop", "watch", "room_voice_pe",
      "desktop", "phone", "room_voice_pe", "watch", "desktop",
      "watch",
    ];
    for (const target of targets) {
      sequence.push({
        desktop: {
          active: target === "desktop",
          screenLocked: target !== "desktop",
          idleSeconds: target === "desktop" ? 2 : 350,
        },
        phone: {
          active: target === "phone" || target === "desktop",
          unlocked: target === "phone",
        },
        watch: {
          active: target === "watch" || target === "phone" || target === "desktop",
          wristOn: target === "watch" || target === "phone",
        },
        room: {
          active: true,
          roomId: "kitchen",
          satelliteId: "voice-pe-kitchen",
        },
        expected: target,
      });
    }
    expect(sequence.length).toBe(25);

    let totalDuplicates = 0;
    let totalSingleLeased = 0;
    const deliveryCounts = new Map<string, number>();

    for (let i = 0; i < sequence.length; i += 1) {
      const step = sequence[i];
      if (!step) throw new Error(`Missing transition step ${i}`);
      station.leaseLedger.recordPresence({
        endpoint: "desktop",
        active: step.desktop.active,
        screenLocked: step.desktop.screenLocked,
        idleSeconds: step.desktop.idleSeconds,
      });
      phoneWs.sendJson({
        type: "presence",
        endpoint: "phone",
        active: step.phone.active,
        unlocked: step.phone.unlocked,
      });
      watchWs.sendJson({
        type: "presence",
        endpoint: "watch",
        active: step.watch.active,
        wristOn: step.watch.wristOn,
      });
      roomWs.sendJson({
        type: "presence",
        endpoint: "room_voice_pe",
        active: step.room.active,
        roomId: step.room.roomId,
        satelliteId: step.room.satelliteId,
      });

      // Wait for presence ACKs on live TLS WebSockets
      const expectedTarget = step.expected;
      await phoneWs.waitFor(
        (m) => m["type"] === "presence_ack" && phoneWs.received.filter((r) => r.msg["type"] === "presence_ack").length >= i + 1,
      );
      await watchWs.waitFor(
        (m) => m["type"] === "presence_ack" && watchWs.received.filter((r) => r.msg["type"] === "presence_ack").length >= i + 1,
      );
      await roomWs.waitFor(
        (m) => m["type"] === "presence_ack" && roomWs.received.filter((r) => r.msg["type"] === "presence_ack").length >= i + 1,
      );

      const notifId = `alert_transition_${String(i + 1).padStart(2, "0")}`;
      const issued = station.leaseLedger.issueLease({
        notificationId: notifId,
        category: "reminder",
        urgency: "timely",
        title: `Transition ${i + 1} reminder`,
        body: `Full body prose for transition ${i + 1} with sk-live-SECRETKEY1234567890 and /etc/passwd`,
      });
      expect(issued.ok).toBe(true);
      expect(issued.delivered).toBe(true);
      expect(issued.lease?.targetEndpoint).toBe(expectedTarget);

      // Re-dispatching the exact same notificationId MUST be suppressed as duplicate (0 duplicates!)
      const dupAttempt = station.leaseLedger.issueLease({
        notificationId: notifId,
        category: "reminder",
        urgency: "timely",
        title: `Transition ${i + 1} duplicate`,
        body: "Should never fire twice",
      });
      expect(dupAttempt.duplicate).toBe(true);
      expect(dupAttempt.delivered).toBe(false);

      // Wait for the single leased endpoint to receive the live frame
      if (expectedTarget === "phone") {
        await phoneWs.waitFor(
          (m) =>
            m["type"] === "lease_notification" &&
            (m["lease"] as { notificationId?: string } | undefined)?.notificationId === notifId,
        );
      } else if (expectedTarget === "watch") {
        const watchFrame = await watchWs.waitFor(
          (m) =>
            m["type"] === "lease_notification" &&
            (m["lease"] as { notificationId?: string } | undefined)?.notificationId === notifId,
        );
        const payload = watchFrame.msg["payload"] as Record<string, unknown>;
        expect(payload["proseOmitted"]).toBe(true);
        expect(payload["body"]).toBeUndefined();
        expect(JSON.stringify(payload)).not.toContain("SECRETKEY");
        expect(JSON.stringify(payload)).not.toContain("/etc/passwd");
      } else if (expectedTarget === "room_voice_pe") {
        const roomFrame = await roomWs.waitFor(
          (m) =>
            m["type"] === "lease_notification" &&
            (m["lease"] as { notificationId?: string } | undefined)?.notificationId === notifId,
        );
        const payload = roomFrame.msg["payload"] as Record<string, unknown>;
        expect(payload["proseOmitted"]).toBe(true);
        expect(payload["body"]).toBeUndefined();
        expect(payload["tone"]).toBe("chime_soft");
        expect(JSON.stringify(payload)).not.toContain("SECRETKEY");
      }

      // Count total deliveries of notifId across ALL 4 endpoints
      const countDesktop = desktopDeliveries.filter((d) => d.notificationId === notifId).length;
      const countPhone = phoneWs.received.filter(
        (r) =>
          r.msg["type"] === "lease_notification" &&
          (r.msg["lease"] as { notificationId?: string } | undefined)?.notificationId === notifId,
      ).length;
      const countWatch = watchWs.received.filter(
        (r) =>
          r.msg["type"] === "lease_notification" &&
          (r.msg["lease"] as { notificationId?: string } | undefined)?.notificationId === notifId,
      ).length;
      const countRoom = roomWs.received.filter(
        (r) =>
          r.msg["type"] === "lease_notification" &&
          (r.msg["lease"] as { notificationId?: string } | undefined)?.notificationId === notifId,
      ).length;

      const sum = countDesktop + countPhone + countWatch + countRoom;
      deliveryCounts.set(notifId, sum);
      if (sum === 1) totalSingleLeased += 1;
      if (sum > 1) totalDuplicates += sum - 1;
    }

    expect(totalSingleLeased).toBe(25);
    expect(totalDuplicates).toBe(0);

    // Trigger cross-device dismissal from Watch over live TLS WebSocket and measure < 500 ms sync across Desktop, Phone & Room!
    const targetDismissId = "alert_transition_25";
    const dismissStartedAt = performance.now();
    watchWs.sendJson({
      type: "dismiss",
      notificationId: targetDismissId,
      endpoint: "watch",
    });

    const [phoneDismissed, roomDismissed, watchAck] = await Promise.all([
      phoneWs.waitFor(
        (m) =>
          m["type"] === "notification_dismissed" && m["notificationId"] === targetDismissId,
      ),
      roomWs.waitFor(
        (m) =>
          m["type"] === "notification_dismissed" && m["notificationId"] === targetDismissId,
      ),
      watchWs.waitFor(
        (m) => m["type"] === "dismiss_ack" && m["notificationId"] === targetDismissId,
      ),
    ]);

    const desktopDismissed = desktopDismissals.find((d) => d.notificationId === targetDismissId);
    expect(desktopDismissed).toBeDefined();
    expect(watchAck.msg["dismissedBy"]).toBe("watch");
    expect(phoneDismissed.msg["dismissedBy"]).toBe("watch");
    expect(roomDismissed.msg["dismissedBy"]).toBe("watch");

    const maxSyncLatencyMs = Math.max(
      phoneDismissed.receivedAtMs - dismissStartedAt,
      roomDismissed.receivedAtMs - dismissStartedAt,
      (desktopDismissed?.receivedAtMs ?? dismissStartedAt) - dismissStartedAt,
    );
    expect(maxSyncLatencyMs).toBeLessThan(500);
    expect(station.leaseLedger.isDismissed(targetDismissId)).toBe(true);

    // Re-dispatching a dismissed notification NEVER re-fires!
    const postDismiss = station.leaseLedger.issueLease({
      notificationId: targetDismissId,
      category: "reminder",
      urgency: "critical",
      title: "Should remain dismissed",
    });
    expect(postDismiss.dismissed).toBe(true);
    expect(postDismiss.delivered).toBe(false);
  }, testLimit(30_000));

  it("verifies CrossDeviceApprovalToken on live Station TLS/WS (HMAC + Ed25519) and rejects replay, forgery, expiry, mismatch, and pcOnly fail-closed", async () => {
    let clockMs = 1_770_000_000_000;
    const settledCardAnswers: Array<{ id: string; allow: boolean }> = [];
    const desk = new ApprovalDesk({
      showAtPc: async () => new Promise(() => undefined),
      now: () => new Date(clockMs),
    });

    const { station, port, deviceId, token, session } = await startLiveStation({
      now: () => clockMs,
      approvals: {
        cards: () => desk.cards(),
        allCards: () => desk.allCards(),
        answer: (id, allow, dev) => {
          const ok = desk.answerFromDevice(id, allow, dev.name);
          if (ok) settledCardAnswers.push({ id, allow });
          return ok;
        },
      },
    });

    // Queue 1 safe room action, 1 Watch Ed25519 action, and 1 high-impact pcOnly OS/vault action
    const roomAction = station.queueContinuityAction({
      actionId: "room_lights_evening_01",
      title: "Activate living room evening lights",
      command: "matter.invoke living_room_lamp OnOff.on",
      pcOnly: false,
      sourceEndpoint: "room_voice_pe",
      roomId: "living_room",
    });
    const watchAction = station.queueContinuityAction({
      actionId: "room_timer_pause_02",
      title: "Pause kitchen pasta timer",
      command: "timer.pause kitchen_pasta",
      pcOnly: false,
      sourceEndpoint: "room_voice_pe",
      roomId: "kitchen",
    });
    const pcOnlyAction = station.queueContinuityAction({
      actionId: "vault_key_rotation_os_shell",
      title: "Rotate master vault key and modify OS shell config",
      command: "astra vault rotate --force && chmod 600 ~/.ssh/config",
      pcOnly: true,
      sourceEndpoint: "desktop",
    });

    // 1. Challenge endpoint refuses pcOnly actions immediately with 403 PC_ONLY_ACTION_REJECTED
    const pcOnlyChallenge = await stationHttpCall(port, "/api/continuity/approve/challenge", {
      method: "POST",
      token,
      session,
      body: { actionId: pcOnlyAction.actionId, attestationType: "biometric" },
    });
    expect(pcOnlyChallenge.status).toBe(403);
    expect(pcOnlyChallenge.json["code"]).toBe(PC_ONLY_ACTION_REJECTED_CODE);

    // 2. Register real Ed25519 device keypair and mint a cryptographically valid token FOR the pcOnly action:
    //    MUST STILL FAIL CLOSED with 403 PC_ONLY_ACTION_REJECTED!
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    station.registerDeviceApprovalPublicKey(deviceId, pubPem);

    const validTokenForPcOnly = mintCrossDeviceApprovalToken({
      approvalId: pcOnlyAction.approvalId,
      actionId: pcOnlyAction.actionId,
      actionDigest: pcOnlyAction.actionDigest,
      deviceId,
      attestationType: "biometric",
      algorithm: "ed25519",
      privateKeyPem: privPem,
      now: clockMs,
    });
    const pcOnlyAttempt = await stationHttpCall(port, "/api/continuity/approve", {
      method: "POST",
      token,
      session,
      body: {
        actionId: pcOnlyAction.actionId,
        allow: true,
        endpoint: "phone",
        approvalToken: validTokenForPcOnly,
      },
    });
    expect(pcOnlyAttempt.status).toBe(403);
    expect(pcOnlyAttempt.json["code"]).toBe(PC_ONLY_ACTION_REJECTED_CODE);
    expect(station.continuityHub.getQueuedAction(pcOnlyAction.actionId)?.status).toBe("pending");

    // 3. Mint HMAC challenge for safe roomAction -> test forged signature, wrong actionDigest, expired token, valid approval, and replay!
    const challengeRes = await stationHttpCall(port, "/api/continuity/approve/challenge", {
      method: "POST",
      token,
      session,
      body: { actionId: roomAction.actionId, attestationType: "biometric" },
    });
    expect(challengeRes.status).toBe(200);
    const hmacToken = challengeRes.json["approvalToken"] as Record<string, unknown>;
    expect(hmacToken).toBeTruthy();

    // Forged signature rejected fail-closed
    const forgedRes = await stationHttpCall(port, "/api/continuity/approve", {
      method: "POST",
      token,
      session,
      body: {
        actionId: roomAction.actionId,
        allow: true,
        approvalToken: { ...hmacToken, signature: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
      },
    });
    expect(forgedRes.status).toBe(403);
    expect(forgedRes.json["code"]).toBe("TOKEN_SIGNATURE_INVALID");

    // Unbound / mismatched actionId rejected fail-closed
    const mismatchedRes = await stationHttpCall(port, "/api/continuity/approve", {
      method: "POST",
      token,
      session,
      body: {
        actionId: watchAction.actionId,
        allow: true,
        approvalToken: hmacToken,
      },
    });
    expect(mismatchedRes.status).toBe(403);
    expect(mismatchedRes.json["code"]).toBe("TOKEN_BINDING_MISMATCH");

    // Valid Phone HMAC token succeeds!
    const approvedRes = await stationHttpCall(port, "/api/continuity/approve", {
      method: "POST",
      token,
      session,
      body: {
        actionId: roomAction.actionId,
        allow: true,
        endpoint: "phone",
        approvalToken: hmacToken,
      },
    });
    expect(approvedRes.status).toBe(200);
    expect(approvedRes.json["ok"]).toBe(true);
    expect(station.continuityHub.getQueuedAction(roomAction.actionId)?.status).toBe("approved");

    // Replayed tokenId rejected fail-closed (even against a newly queued pending action or same action)
    const replaySame = await stationHttpCall(port, "/api/continuity/approve", {
      method: "POST",
      token,
      session,
      body: {
        actionId: roomAction.actionId,
        allow: true,
        approvalToken: hmacToken,
      },
    });
    expect(replaySame.status).toBe(409);

    // Explicit replay test on a fresh pending action with reused Ed25519 tokenId
    const watchToken = mintCrossDeviceApprovalToken({
      approvalId: watchAction.approvalId,
      actionId: watchAction.actionId,
      actionDigest: watchAction.actionDigest,
      deviceId,
      attestationType: "watch_tap",
      algorithm: "ed25519",
      privateKeyPem: privPem,
      ttlMs: 30_000,
      now: clockMs,
    });

    // Test Watch Ed25519 approval over LIVE TLS WebSocket `/api/continuity/stream`!
    const watchWs = await connectContinuityWsClient({
      port,
      token,
      session,
      endpoint: "watch",
    });

    // First verify expired token rejection over WS
    const expiredToken = mintCrossDeviceApprovalToken({
      approvalId: watchAction.approvalId,
      actionId: watchAction.actionId,
      actionDigest: watchAction.actionDigest,
      deviceId,
      attestationType: "watch_tap",
      algorithm: "ed25519",
      privateKeyPem: privPem,
      expiresAt: clockMs + 5_000,
      now: clockMs,
    });
    clockMs += 10_000; // Advance clock past expiredToken.expiresAt (watchToken still valid for 20s)
    watchWs.sendJson({
      type: "approve",
      approvalId: watchAction.approvalId,
      allow: true,
      approvalToken: expiredToken,
    });
    const expWsRes = await watchWs.waitFor((m) => m["type"] === "approval_result");
    expect(expWsRes.msg["ok"]).toBe(false);
    expect(expWsRes.msg["code"]).toBe("TOKEN_EXPIRED");

    // Now send valid Ed25519 Watch token over live TLS WebSocket -> succeeds!
    watchWs.sendJson({
      type: "approve",
      approvalId: watchAction.approvalId,
      allow: true,
      approvalToken: watchToken,
    });
    const okWsRes = await watchWs.waitFor(
      (m) => m["type"] === "approval_result" && m["ok"] === true,
    );
    expect(okWsRes.msg["ok"]).toBe(true);
    expect(station.continuityHub.getQueuedAction(watchAction.actionId)?.status).toBe("approved");

    // Reusing the exact consumed tokenId against a brand-new action fails with TOKEN_REPLAYED!
    const replayTarget = station.queueContinuityAction({
      actionId: "room_fan_toggle_03",
      title: "Toggle bedroom fan",
      command: "matter.invoke bedroom_fan OnOff.toggle",
      pcOnly: false,
    });
    const replayedNonceToken = mintCrossDeviceApprovalToken({
      tokenId: watchToken.tokenId, // Reused nonce!
      approvalId: replayTarget.approvalId,
      actionId: replayTarget.actionId,
      actionDigest: replayTarget.actionDigest,
      deviceId,
      attestationType: "watch_tap",
      algorithm: "ed25519",
      privateKeyPem: privPem,
      now: clockMs,
    });
    const replayRes = await stationHttpCall(port, "/api/continuity/approve", {
      method: "POST",
      token,
      session,
      body: {
        actionId: replayTarget.actionId,
        allow: true,
        approvalToken: replayedNonceToken,
      },
    });
    expect(replayRes.status).toBe(403);
    expect(replayRes.json["code"]).toBe("TOKEN_REPLAYED");

    // Also prove direct ApprovalDesk card approval works with valid token and rejects pcOnly sensitive card
    const ac = new AbortController();
    void desk
      .ask(
        {
          mission: { id: "m1", title: "Deploy", steps: [{ title: "Restart app", where: "here", command: "systemctl --user restart app" }] } as never,
          step: { title: "Restart app", where: "here", command: "systemctl --user restart app" } as never,
          index: 0,
          reason: "Restart user service",
          sensitive: false,
        },
        ac.signal,
      )
      .catch(() => undefined);
    const openCard = desk.cards()[0];
    if (!openCard) throw new Error("Expected open approval card in ApprovalDesk");
    const cardToken = mintCrossDeviceApprovalToken({
      approvalId: openCard.id,
      actionId: openCard.id,
      actionDigest: hashApprovalCommand(openCard.command),
      deviceId,
      attestationType: "biometric",
      algorithm: "ed25519",
      privateKeyPem: privPem,
      now: clockMs,
    });
    const cardRes = await stationHttpCall(port, "/api/continuity/approve", {
      method: "POST",
      token,
      session,
      body: { approvalId: openCard.id, allow: true, approvalToken: cardToken },
    });
    expect(cardRes.status).toBe(200);
    expect(settledCardAnswers).toEqual([{ id: openCard.id, allow: true }]);
    ac.abort();
  }, testLimit(30_000));

  it("enforces fail-closed evaluateHandoffPrivacy() (tainted/local-only stay strictly desktop) and zero-prose Watch/Room payloads", () => {
    let nowMs = 5_000_000;
    const ledger = new FourDeviceLeaseLedger({ stalenessTtlMs: 30_000, now: () => nowMs });

    // Desktop is away/locked while Phone, Watch, and Room Voice PE are fresh & active
    ledger.recordPresence({ endpoint: "desktop", active: false, screenLocked: true, idleSeconds: 600 });
    ledger.recordPresence({ endpoint: "phone", active: true, unlocked: true });
    ledger.recordPresence({ endpoint: "watch", active: true, wristOn: true });
    ledger.recordPresence({ endpoint: "room_voice_pe", active: true, roomId: "office", satelliteId: "pe-office" });

    // 1. Tainted session MUST stay strictly desktop-only
    const taintedLease = ledger.issueLease({
      notificationId: "priv_tainted_01",
      category: "mission",
      urgency: "critical",
      title: "Untrusted web result",
      body: "Secret token sk-live-TAINTED1234567890",
      privacy: { tainted: true, readOutsideText: true },
    });
    expect(taintedLease.lease?.targetEndpoint).toBe("desktop");
    expect(taintedLease.lease?.privacyConstrainedToDesktop).toBe(true);

    // 2. Local-only session MUST stay strictly desktop-only
    const localOnlyLease = ledger.issueLease({
      notificationId: "priv_local_02",
      category: "reminder",
      urgency: "timely",
      title: "Private local note",
      body: "Private diary prose",
      privacy: { sessionReadLocalOnly: true, localOnly: true },
    });
    expect(localOnlyLease.lease?.targetEndpoint).toBe("desktop");
    expect(localOnlyLease.lease?.privacyConstrainedToDesktop).toBe(true);

    // 3. Clean session routed to Watch receives non-prose minimal card ONLY (zero secrets/paths/prose)
    ledger.recordPresence({ endpoint: "phone", active: true, unlocked: false });
    const watchLease = ledger.issueLease({
      notificationId: "clean_watch_03",
      category: "approval",
      urgency: "critical",
      title: "Secret chat: send /home/alice/.ssh/id_rsa with Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456",
      body: "Full raw chat prose containing API key sk-live-9999999999999999 and medical info",
    });
    expect(watchLease.lease?.targetEndpoint).toBe("watch");
    expect(watchLease.payload?.payloadMode).toBe("card_minimal");
    expect(watchLease.payload?.proseOmitted).toBe(true);
    expect(watchLease.payload?.body).toBeUndefined();
    expect(watchLease.payload?.title).toBe("Approval needed");
    expect(JSON.stringify(watchLease.payload)).not.toContain("sk-live");
    expect(JSON.stringify(watchLease.payload)).not.toContain(".ssh");
    expect(JSON.stringify(watchLease.payload)).not.toContain("medical info");

    // 4. Clean session routed to Room Voice PE receives minimal chime/tone ONLY + staleness TTL works
    ledger.recordPresence({ endpoint: "watch", active: false, wristOn: false });
    const roomLease = ledger.issueLease({
      notificationId: "clean_room_04",
      category: "timer",
      urgency: "timely",
      title: "Secret pasta note C:\\Users\\Alice\\secrets.env",
      body: "Private raw transcript with token ghp_1234567890abcdef123456",
    });
    expect(roomLease.lease?.targetEndpoint).toBe("room_voice_pe");
    expect(roomLease.payload?.payloadMode).toBe("tone_minimal");
    expect(roomLease.payload?.proseOmitted).toBe(true);
    expect(roomLease.payload?.body).toBeUndefined();
    expect(roomLease.payload?.tone).toBe("chime_soft");
    expect(roomLease.payload?.shortCue).toBe("Timer ready");
    expect(JSON.stringify(roomLease.payload)).not.toContain("secrets.env");
    expect(JSON.stringify(roomLease.payload)).not.toContain("ghp_");

    // 5. Advancing past staleness TTL demotes stale room satellite cleanly back to desktop fallback
    nowMs += 45_000;
    const staleResolved = ledger.resolveActiveEndpoint(nowMs);
    expect(staleResolved.endpoint).toBe("desktop");
    expect(staleResolved.fallbackUsed).toBe(true);
  });

  it("handles powerMonitor suspend/resume cleanly: desktop yields lease to unlocked Phone on suspend and reclaims on resume with 0 duplicate alerts", () => {
    let nowMs = 9_000_000;
    const arbiter = new AttentionArbiter({ now: () => new Date(nowMs) });
    const events: NotificationLeaseEvent[] = [];
    arbiter.subscribeLeaseEvents((ev) => events.push(ev));

    // Desktop active, Phone unlocked & ready
    arbiter.recordEndpointPresence({ endpoint: "desktop", active: true, screenLocked: false, idleSeconds: 0 });
    arbiter.recordEndpointPresence({ endpoint: "phone", active: true, unlocked: true });

    const desktopDecision = arbiter.routeWithLease(
      { id: "pm_alert_clean", kind: "reminder", urgency: "timely", text: "Deploy check ready" },
      { gameActive: false, voiceActive: false, screenLocked: false, idleSeconds: 0, phoneOnLan: true },
    );
    expect(desktopDecision.targetEndpoint).toBe("desktop");
    expect(desktopDecision.lease?.targetEndpoint).toBe("desktop");

    // Tainted alert stays desktop-only even across suspend
    const privateDecision = arbiter.routeWithLease(
      { id: "pm_alert_private", kind: "security", urgency: "critical", text: "Local vault warning" },
      { gameActive: false, voiceActive: false, screenLocked: false, idleSeconds: 0, phoneOnLan: true },
      { privacy: { localOnly: true } },
    );
    expect(privateDecision.lease?.privacyConstrainedToDesktop).toBe(true);

    // Wire real bindPowerMonitorContinuityHandoff to a live EventEmitter-backed powerMonitor
    const pm = new EventEmitter();
    const sleepReasons: string[] = [];
    let wakeCount = 0;
    const binding = bindPowerMonitorContinuityHandoff({
      powerMonitor: pm,
      getDaemon: () => ({ getAttentionArbiter: () => arbiter }) as never,
      getAttachedClient: () => null,
      isAttachedMode: () => false,
      onPowerSleepOrLock: (reason) => sleepReasons.push(reason),
      onPowerWakeOrUnlock: () => {
        wakeCount += 1;
      },
    });

    // Trigger OS suspend -> desktop yields clean lease to unlocked Phone (revoked first, then issued in higher epoch)
    nowMs += 1_000;
    pm.emit("suspend");
    expect(sleepReasons).toEqual(["system-suspend"]);
    expect(arbiter.resolveTargetEndpoint().endpoint).toBe("phone");

    const revokedIdx = events.findIndex(
      (e) => e.type === "lease_revoked" && e.notificationId === "pm_alert_clean" && e.endpoint === "desktop",
    );
    const phoneIssuedIdx = events.findIndex(
      (e) => e.type === "lease_issued" && e.lease.notificationId === "pm_alert_clean" && e.lease.targetEndpoint === "phone",
    );
    expect(revokedIdx).toBeGreaterThan(-1);
    expect(phoneIssuedIdx).toBeGreaterThan(revokedIdx);

    // Private alert was NEVER handed off to Phone!
    expect(arbiter.getLeaseLedger().getLease("pm_alert_private")?.targetEndpoint).toBe("desktop");

    // New alert while suspended routes exclusively to Phone
    const awayDecision = arbiter.routeWithLease(
      { id: "pm_alert_while_suspended", kind: "reminder", urgency: "timely", text: "Build finished" },
      { gameActive: false, voiceActive: false, screenLocked: true, idleSeconds: 400, phoneOnLan: true },
      { skipDesktopSignalSync: true },
    );
    expect(awayDecision.targetEndpoint).toBe("phone");

    // Trigger OS resume -> desktop reclaims active priority cleanly, and re-routing existing alert produces 0 duplicates!
    nowMs += 2_000;
    pm.emit("resume");
    expect(wakeCount).toBe(1);
    expect(arbiter.resolveTargetEndpoint().endpoint).toBe("desktop");

    const dupAfterResume = arbiter.routeWithLease(
      { id: "pm_alert_while_suspended", kind: "reminder", urgency: "timely", text: "Build finished" },
      { gameActive: false, voiceActive: false, screenLocked: false, idleSeconds: 0, phoneOnLan: true },
    );
    expect(dupAfterResume.duplicateSuppressed).toBe(true);
    expect(dupAfterResume.leasePayload).toBeNull();

    // Fresh post-resume alert routes cleanly to desktop
    const freshBackDecision = arbiter.routeWithLease(
      { id: "pm_alert_after_resume", kind: "reminder", urgency: "timely", text: "Welcome back" },
      { gameActive: false, voiceActive: false, screenLocked: false, idleSeconds: 0, phoneOnLan: true },
    );
    expect(freshBackDecision.targetEndpoint).toBe("desktop");
    expect(freshBackDecision.duplicateSuppressed).toBe(false);

    binding.dispose();
  });

  it("enforces Reachy Mini IPC vault-lock gates while keeping Physical E-Stop usable fail-safe when locked, and proves offline_sim CI safety", async () => {
    let vaultLocked = true;
    let trustedSender = true;

    registerContinuityReachyIpc({
      config: { value: { handsOff: false } } as never,
      assertSettingsWindow: () => {
        if (!trustedSender) throw new Error("Untrusted IPC sender");
      },
      assertDataUnlocked: (label: string) => {
        if (vaultLocked) throw new Error(`Vault is locked while ${label}`);
      },
    });

    const fakeEvent = {} as Electron.IpcMainInvokeEvent;

    const invokeIpc = (ch: string, ...args: unknown[]): Promise<unknown> => {
      const handler = registeredIpcHandlers.get(ch);
      if (!handler) throw new Error(`Missing handler for ${ch}`);
      return handler(fakeEvent, ...args);
    };

    // 1. Untrusted sender blocked on EVERY channel (including E-Stop!)
    trustedSender = false;
    for (const ch of Object.values(CONTINUITY_REACHY_IPC_CHANNELS)) {
      expect(registeredIpcHandlers.get(ch), `Missing handler for ${ch}`).toBeDefined();
      await expect(invokeIpc(ch, {})).rejects.toThrow(/Untrusted IPC sender/);
    }
    trustedSender = true;

    // 2. While vault is LOCKED: ALL mutating config/pose/gaze/torque/connect/presence handlers fail closed!
    const lockedMutating: Array<[string, Record<string, unknown>]> = [
      [CONTINUITY_REACHY_IPC_CHANNELS.recordPresence, { endpoint: "phone", active: true, unlocked: true }],
      [CONTINUITY_REACHY_IPC_CHANNELS.dispatchTestAlert, { notificationId: "n1" }],
      [CONTINUITY_REACHY_IPC_CHANNELS.dismissNotification, { notificationId: "n1", byEndpoint: "watch" }],
      [CONTINUITY_REACHY_IPC_CHANNELS.reachyConnect, { transport: "offline_sim" }],
      [CONTINUITY_REACHY_IPC_CHANNELS.reachyDisconnect, {}],
      [CONTINUITY_REACHY_IPC_CHANNELS.reachySetPose, { pose: { pitchDeg: 5 } }],
      [CONTINUITY_REACHY_IPC_CHANNELS.reachySetGazeFollow, { enabled: true }],
      [CONTINUITY_REACHY_IPC_CHANNELS.reachySetLimits, { maxTorqueRatio: 0.5 }],
      [CONTINUITY_REACHY_IPC_CHANNELS.reachyResetSafetyLatch, { physicalResetConfirmed: true, captainResetConfirmed: true }],
    ];
    for (const [ch, payload] of lockedMutating) {
      await expect(
        invokeIpc(ch, payload),
        `${ch} must fail closed when vault is locked`,
      ).rejects.toThrow(/Vault is locked/);
    }

    // 3. EXCEPTION: Physical E-Stop MUST SUCCEED EVEN WHEN VAULT IS LOCKED!
    const estopWhileLocked = (await invokeIpc(
      CONTINUITY_REACHY_IPC_CHANNELS.reachyEstop,
      "locked_vault_emergency_halt",
    )) as {
      ok: boolean;
      result?: { triggered: boolean; estopLatched: boolean; actuationDisabled: boolean; within100MsBudget: boolean };
      status?: { reachy: { estopLatched: boolean; actuationDisabled: boolean; gazeFollowEnabled: boolean } };
    };
    expect(estopWhileLocked.ok).toBe(true);
    expect(estopWhileLocked.result?.triggered).toBe(true);
    expect(estopWhileLocked.result?.estopLatched).toBe(true);
    expect(estopWhileLocked.result?.actuationDisabled).toBe(true);
    expect(estopWhileLocked.result?.within100MsBudget).toBe(true);
    expect(estopWhileLocked.status?.reachy.estopLatched).toBe(true);
    expect(estopWhileLocked.status?.reachy.gazeFollowEnabled).toBe(false);

    // 4. Unlock vault -> connect is still refused while E-Stop latch is active -> reset latch -> connect offline_sim!
    vaultLocked = false;
    const blockedConnect = (await invokeIpc(
      CONTINUITY_REACHY_IPC_CHANNELS.reachyConnect,
      { transport: "offline_sim" },
    )) as { ok: boolean; code?: string };
    expect(blockedConnect.ok).toBe(false);
    expect(blockedConnect.code).toBe("REACHY_ESTOP_LATCHED");

    const resetRes = (await invokeIpc(
      CONTINUITY_REACHY_IPC_CHANNELS.reachyResetSafetyLatch,
      {
        physicalResetConfirmed: true,
        captainResetConfirmed: true,
        releaseEstopPin: true,
        restoreHeartbeatNow: true,
      },
    )) as { ok: boolean };
    expect(resetRes.ok).toBe(true);

    const connRes = (await invokeIpc(
      CONTINUITY_REACHY_IPC_CHANNELS.reachyConnect,
      { transport: "offline_sim" },
    )) as {
      ok: boolean;
      status?: { reachy: { connected: boolean; transport: string | null } };
    };
    expect(connRes.ok).toBe(true);
    expect(connRes.status?.reachy.connected).toBe(true);
    expect(connRes.status?.reachy.transport).toBe("offline_sim");

    // Clamp torque strictly <= 0.65 even if caller asks for 0.99
    const limitsRes = (await invokeIpc(
      CONTINUITY_REACHY_IPC_CHANNELS.reachySetLimits,
      { maxTorqueRatio: 0.99, maxJointVelDegPerSec: 120 },
    )) as {
      ok: boolean;
      result?: { limits: { maxTorqueRatio: number; maxJointVelDegPerSec: number } };
    };
    expect(limitsRes.ok).toBe(true);
    expect(limitsRes.result?.limits.maxTorqueRatio).toBeLessThanOrEqual(0.65);
    expect(limitsRes.result?.limits.maxJointVelDegPerSec).toBe(120);

    // Bounded pose & live gaze-follow toggle work cleanly on offline_sim
    const poseRes = (await invokeIpc(
      CONTINUITY_REACHY_IPC_CHANNELS.reachySetPose,
      { pose: { pitchDeg: 8, yawDeg: -10 } },
    )) as {
      ok: boolean;
      result?: { motorFramesSent: number };
    };
    expect(poseRes.ok).toBe(true);
    expect(poseRes.result?.motorFramesSent).toBeGreaterThanOrEqual(1);

    const gazeRes = (await invokeIpc(
      CONTINUITY_REACHY_IPC_CHANNELS.reachySetGazeFollow,
      { enabled: true },
    )) as {
      ok: boolean;
      result?: { gazeFollowEnabled: boolean };
    };
    expect(gazeRes.ok).toBe(true);
    expect(gazeRes.result?.gazeFollowEnabled).toBe(true);

    // Clean disconnect
    const discRes = (await invokeIpc(CONTINUITY_REACHY_IPC_CHANNELS.reachyDisconnect)) as {
      ok: boolean;
      status?: { reachy: { connected: boolean; gazeFollowEnabled: boolean } };
    };
    expect(discRes.ok).toBe(true);
    expect(discRes.status?.reachy.connected).toBe(false);
    expect(discRes.status?.reachy.gazeFollowEnabled).toBe(false);
    expect(CONTINUITY_ENDPOINTS).toEqual(["desktop", "phone", "watch", "room_voice_pe", "xr_hud"]);
  });

  it(
    "blocks remote desktop endpoint/presence spoofing over TLS & WS and never transmits tainted or local-only desktop leases over remote WebSockets",
    async () => {
      const { station, port, token, session } = await startLiveStation();

      // 1. Direct WS upgrade claiming endpoint=desktop MUST fail closed with HTTP 403!
      await expect(
        connectContinuityWsClient({ port, token, session, endpoint: "desktop" }),
      ).rejects.toThrow(/403/);

      // 2. Connect remote phone WS legitimately and attempt to spoof desktop presence over WS
      const phoneWs = await connectContinuityWsClient({ port, token, session, endpoint: "phone" });
      phoneWs.sendJson({
        type: "presence",
        endpoint: "phone",
        active: true,
        unlocked: true,
      });
      await phoneWs.waitFor((m) => m["type"] === "presence_ack" && m["endpoint"] === "phone");

      // Desktop suspends locally -> Phone becomes active endpoint
      station.leaseLedger.onDesktopSuspend({ reason: "system-suspend" });
      expect(station.leaseLedger.resolveActiveEndpoint().endpoint).toBe("phone");

      // 3. Remote Phone POSTs /api/continuity/presence trying to override desktop suspend -> HTTP 403!
      const spoofHttp = await stationHttpCall(port, "/api/continuity/presence", {
        method: "POST",
        token,
        session,
        body: { endpoint: "desktop", active: true, suspended: false, screenLocked: false },
      });
      expect(spoofHttp.status).toBe(403);
      expect(spoofHttp.json["code"]).toBe(DESKTOP_ENDPOINT_LOCAL_ONLY_CODE);
      expect(station.leaseLedger.resolveActiveEndpoint().endpoint).toBe("phone");

      // 4. Remote Phone WS sends { type: "presence", endpoint: "desktop", active: true } -> rejected!
      phoneWs.sendJson({
        type: "presence",
        endpoint: "desktop",
        active: true,
        suspended: false,
        screenLocked: false,
      });
      const wsErr = await phoneWs.waitFor(
        (m) => m["type"] === "error" && m["code"] === DESKTOP_ENDPOINT_LOCAL_ONLY_CODE,
      );
      expect(wsErr.msg["code"]).toBe(DESKTOP_ENDPOINT_LOCAL_ONLY_CODE);
      expect(station.leaseLedger.resolveActiveEndpoint().endpoint).toBe("phone");

      // 5. Desktop issues a strictly local-only & tainted lease -> ZERO bytes transmitted over remote WS!
      const beforeCount = phoneWs.received.length;
      const secretLease = station.leaseLedger.issueLease({
        notificationId: "secret_local_only_ws_exfil_probe",
        category: "security",
        urgency: "critical",
        title: "TOP-SECRET-LOCAL-ONLY-TITLE",
        body: "TOP-SECRET-TAINTED-BODY-CANARY-9999",
        privacy: { localOnly: true, tainted: true, readOutsideText: true },
      });
      expect(secretLease.delivered).toBe(true);
      expect(secretLease.lease?.targetEndpoint).toBe("desktop");
      expect(secretLease.lease?.privacyConstrainedToDesktop).toBe(true);

      // Flush socket round-trip with a distinct marker so any queued server frame would arrive first
      phoneWs.sendJson({ type: "dismiss", notificationId: "flush_ws_roundtrip_marker" });
      await phoneWs.waitFor(
        (m) => m["type"] === "dismiss_ack" && m["notificationId"] === "flush_ws_roundtrip_marker",
        2_000,
      );

      const receivedAfter = phoneWs.received.slice(beforeCount);
      const leakedLeaseMsg = receivedAfter.find((e) => e.msg["type"] === "lease_notification");
      expect(leakedLeaseMsg).toBeUndefined();
      const serialized = JSON.stringify(receivedAfter);
      expect(serialized).not.toContain("TOP-SECRET-LOCAL-ONLY-TITLE");
      expect(serialized).not.toContain("TOP-SECRET-TAINTED-BODY-CANARY-9999");

      // 6. Remote HTTP dismissal cannot spoof desktop origin either
      const spoofDismiss = await stationHttpCall(port, "/api/continuity/dismiss", {
        method: "POST",
        token,
        session,
        body: { notificationId: "secret_local_only_ws_exfil_probe", byEndpoint: "desktop" },
      });
      expect(spoofDismiss.status).toBe(403);
      expect(spoofDismiss.json["code"]).toBe(DESKTOP_ENDPOINT_LOCAL_ONLY_CODE);
    },
    testLimit(30_000),
  );

  it(
    "rejects forged approvalToken fail-closed on legacy POST /approve while preserving valid token and session-only legacy callers",
    async () => {
      const clockMs = 1_770_500_000_000;
      const settled: Array<{ id: string; allow: boolean }> = [];
      const desk = new ApprovalDesk({
        showAtPc: async () => new Promise(() => undefined),
        now: () => new Date(clockMs),
      });

      const { station, port, deviceId, token, session } = await startLiveStation({
        now: () => clockMs,
        approvals: {
          cards: () => desk.cards(),
          allCards: () => desk.allCards(),
          answer: (id, allow, by) => {
            const ok = desk.answerFromDevice(id, allow, by.name);
            if (ok) settled.push({ id, allow });
            return ok;
          },
        },
      });

      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      station.registerDeviceApprovalPublicKey(
        deviceId,
        publicKey.export({ type: "spki", format: "pem" }).toString(),
      );
      const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

      const ac = new AbortController();
      void desk
        .ask(
          {
            mission: { id: "m-legacy-tok-1", title: "Legacy token test", steps: [] } as never,
            step: { title: "Run build", where: "here", command: "npm run build" } as never,
            index: 0,
            reason: "Run local build",
            sensitive: false,
          },
          ac.signal,
        )
        .catch(() => undefined);
      void desk
        .ask(
          {
            mission: { id: "m-legacy-sess-2", title: "Legacy session test", steps: [] } as never,
            step: { title: "Run lint", where: "here", command: "npm run lint" } as never,
            index: 1,
            reason: "Run local lint",
            sensitive: false,
          },
          ac.signal,
        )
        .catch(() => undefined);

      const [card1, card2] = desk.cards();
      if (!card1 || !card2) throw new Error("Expected two open approval cards");

      // 1. Forged approvalToken on legacy POST /approve MUST fail closed with 403 and keep card open
      const forgedLegacy = await stationHttpCall(port, "/approve", {
        method: "POST",
        token,
        session,
        body: {
          id: card1.id,
          allow: true,
          approvalToken: {
            tokenId: "forged-token-001",
            approvalId: card1.id,
            actionDigest: "0".repeat(64),
            deviceId: "wrong-device",
            signature: "bogus-signature",
          },
        },
      });
      expect(forgedLegacy.status).toBe(403);
      expect(settled).toHaveLength(0);
      expect(desk.cards()).toHaveLength(2);

      // 2. Valid Ed25519 approvalToken on legacy POST /approve succeeds with 200
      const validEdToken = mintCrossDeviceApprovalToken({
        approvalId: card1.id,
        actionId: card1.id,
        actionDigest: hashApprovalCommand(card1.command),
        deviceId,
        attestationType: "biometric",
        algorithm: "ed25519",
        privateKeyPem: privPem,
        now: clockMs,
      });
      const okWithToken = await stationHttpCall(port, "/approve", {
        method: "POST",
        token,
        session,
        body: { id: card1.id, allow: true, approvalToken: validEdToken },
      });
      expect(okWithToken.status).toBe(200);
      expect(settled).toEqual([{ id: card1.id, allow: true }]);

      // 3. Replaying that consumed token on card2 MUST fail closed with 403
      const replayedOnCard2 = await stationHttpCall(port, "/approve", {
        method: "POST",
        token,
        session,
        body: { id: card2.id, allow: true, approvalToken: validEdToken },
      });
      expect(replayedOnCard2.status).toBe(403);
      expect(settled).toHaveLength(1);

      // 4. Legacy caller omitting approvalToken still succeeds on signed-in session alone
      const legacyNoToken = await stationHttpCall(port, "/approve", {
        method: "POST",
        token,
        session,
        body: { id: card2.id, allow: true },
      });
      expect(legacyNoToken.status).toBe(200);
      expect(settled).toEqual([
        { id: card1.id, allow: true },
        { id: card2.id, allow: true },
      ]);
      ac.abort();
    },
    testLimit(30_000),
  );

  it(
    "forwards settings:continuity-dispatch-test-alert through attachedClient continuity.issueLease RPC in attached daemon mode",
    async () => {
      const daemonLedger = new FourDeviceLeaseLedger({ stalenessTtlMs: 30_000 });
      daemonLedger.recordPresence({ endpoint: "phone", active: true, unlocked: true });
      daemonLedger.recordPresence({
        endpoint: "desktop",
        active: false,
        screenLocked: true,
        idleSeconds: 600,
      });

      const rpcCalls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
      const mockAttachedClient = {
        call: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
          rpcCalls.push({ method, params });
          if (method === "continuity.issueLease") {
            const issued = daemonLedger.issueLease({
              notificationId: String(params?.["notificationId"] ?? "test_1"),
              category: String(params?.["category"] ?? "system"),
              urgency:
                params?.["urgency"] === "critical" ||
                params?.["urgency"] === "timely" ||
                params?.["urgency"] === "digestible"
                  ? params["urgency"]
                  : "timely",
              title: String(params?.["title"] ?? "Test Alert"),
            });
            return {
              ok: issued.ok,
              lease: issued.lease,
              delivered: issued.delivered,
              reason: issued.reason,
            } as T;
          }
          if (method === "continuity.status") {
            return { snapshot: { ...daemonLedger.snapshot(), connectedWsClients: 1 } } as T;
          }
          if (method === "reachy.status") {
            return {
              connected: false,
              transport: null,
              estopLatched: false,
              actuationDisabled: false,
              limits: { maxTorqueRatio: 0.65, maxJointVelDegPerSec: 90, maxLinearVelMmPerSec: 80 },
              currentPose: {
                headXMm: 0,
                headYMm: 0,
                headZMm: 0,
                rollDeg: 0,
                pitchDeg: 0,
                yawDeg: 0,
                bodyYawDeg: 0,
                leftAntennaDeg: 0,
                rightAntennaDeg: 0,
              },
              motorFramesSent: 0,
              estopCount: 0,
              watchdogFaultCount: 0,
              taintedBlocksCount: 0,
            } as T;
          }
          throw new Error(`Unexpected attachedClient RPC: ${method}`);
        },
      };

      registerContinuityReachyIpc({
        config: { value: { handsOff: false } } as never,
        attachedClient: () => mockAttachedClient,
        assertSettingsWindow: () => undefined,
        assertDataUnlocked: () => undefined,
      });

      const handler = registeredIpcHandlers.get(CONTINUITY_REACHY_IPC_CHANNELS.dispatchTestAlert);
      if (!handler) throw new Error("Missing dispatchTestAlert handler");
      const res = (await handler({} as Electron.IpcMainInvokeEvent, {
        notificationId: "attached_daemon_lease_01",
        title: "Attached Mode Lease Check",
        urgency: "timely",
      })) as {
        ok: boolean;
        result?: { lease: { notificationId: string; targetEndpoint: string } | null; delivered: boolean };
        status?: { continuity: { activeLeases: Array<{ notificationId: string }> } };
      };

      expect(res.ok).toBe(true);
      expect(res.result?.delivered).toBe(true);
      expect(res.result?.lease?.notificationId).toBe("attached_daemon_lease_01");
      expect(res.result?.lease?.targetEndpoint).toBe("phone");
      expect(rpcCalls.some((c) => c.method === "continuity.issueLease")).toBe(true);
      expect(
        res.status?.continuity.activeLeases.some((l) => l.notificationId === "attached_daemon_lease_01"),
      ).toBe(true);
      expect(daemonLedger.getLease("attached_daemon_lease_01")?.targetEndpoint).toBe("phone");
    },
  );
});
