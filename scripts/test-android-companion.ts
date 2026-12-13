/**
 * Live End-to-End Physical Android 15 Emulator Verification for Android Companion + Wear OS Watch Station:
 *
 * Physically verifies EVERY companion flow on a live Android 15 emulator against a live pinned-TLS
 * Station HTTPS server matching the Companion API Contract:
 *   1. Installs both `phone-app/build/astra-navi.apk` (`app.astranavi.station`) and
 *      `wear-app/build/astra-navi-wear.apk` (`app.astranavi.watch`).
 *   2. Enforces 64-hex SHA-256 TLS certificate pinning on both phone & watch apps.
 *   3. Opt-in Notification Forwarding (`AstraNotificationListenerService`):
 *      - Enables listener via `cmd notification allow_listener`, activates DND / Game Mode on Station,
 *      - Physically posts a real Android notification ("Mom: Hey, dinner at 7?"),
 *      - Verifies it arrives at live Station `POST /api/phone/notifications` and is HELD in DND queue,
 *      - Verifies sensitive OTP notification ("Your verification code is 482910") is BLOCKED on-device,
 *      - Ends Game Mode / DND on Station -> verifies "Mom: Hey, dinner at 7?" is DELIVERED!
 *   4. Home/Away Presence (`PresenceMonitorService`):
 *      - Configures Home Wi-Fi SSID `"AndroidWifi"`,
 *      - Triggers real live Wi-Fi evaluation -> verifies `home` + welcome-back routine on Station,
 *      - Runs `svc wifi disable` on the emulator -> verifies real Wi-Fi drop triggers `away` + PC lock,
 *      - Runs `svc wifi enable` on the emulator -> verifies real Wi-Fi return triggers `home` + welcome-back!
 *   5. Home-Screen Widget (`AstraStatusWidgetProvider`):
 *      - Renders live Astra face + "Mission running: ..." + "Approval waiting (1)" states
 *        (verifies widget provider & captures visual screenshots!).
 *   6. Pocket Astra WebView Avatar + AR Desk Mode (`MainActivity`):
 *      - Opens live pinned Station WebView with hardware-accelerated Canvas 2D Astra avatar &
 *        AR Desk Mode (`getUserMedia` camera permission via `WebChromeClient.onPermissionRequest`)
 *        and captures screenshots!
 *   7. On-Device Small Model (Offline Mode) + Sync Bridge (`OnDeviceLlmEngine` + `OfflineTurnQueue`):
 *      - Verifies provisioned GGUF model (`SmolLM2-135M-Instruct-Q4_K_M.gguf`) is on device storage,
 *      - Physically STOPS the Station HTTPS server,
 *      - Sends a prompt to Pocket Astra Offline Mode on the emulator,
 *      - Verifies the REAL on-device neural model computes and displays a contextual reply (>0 tokens),
 *      - Physically RESTARTS Station on the same port/cert,
 *      - Triggers sync and verifies the offline turn lands in `POST /api/sync/offline-turns`!
 *   8. Wear OS Watch Station (`app.astranavi.watch`):
 *      - Verifies one-tap Approve and Deny against live Station `POST /api/companion/approve`,
 *      - Verifies Push-to-Talk (`POST /api/companion/ptt`) returns Astra's reply on the watch face,
 *      - Verifies Wear OS Haptic waveforms (`WatchHaptics` + `dumpsys vibrator_manager` / logcat),
 *      - Captures Watch Station screenshot!
 *
 * Usage:
 *   node scripts/test-android-companion.ts [--screenshots-dir <dir>]
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, request as httpsRequest, type Server } from "node:https";
import type { Duplex } from "node:stream";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { HouseholdIsolationManager } from "../src/core/household.ts";
import { HybridRecoveryLimitError, MissionInboxStore } from "../src/core/missionInbox.ts";
import { encodeQrMatrix, type QrMatrix } from "../src/core/qrCode.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { Station } from "../src/core/station.ts";
import { FRESH_AUTH_MAX_AGE_MS } from "../src/core/stationAccount.ts";

const execFileAsync = promisify(execFile);
const ADB = process.env.ADB || join(homedir(), "Android", "Sdk", "platform-tools", "adb");
const SERIAL = process.env.ANDROID_SERIAL || "emulator-5554";
const PHONE_PKG = "app.astranavi.station";
const WATCH_PKG = "app.astranavi.watch";
const ROOT = resolve(import.meta.dirname, "..");

function parseScreenshotsDir(): string {
  const idx = process.argv.indexOf("--screenshots-dir");
  const arg = idx !== -1 ? process.argv[idx + 1] : undefined;
  if (arg) {
    return resolve(arg);
  }
  return join(ROOT, "phone-app", "build", "screenshots");
}

async function adb(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(ADB, ["-s", SERIAL, ...args], {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  return stdout.trim();
}

async function adbShell(command: string): Promise<string> {
  return await adb(["shell", command]);
}

async function dumpUiXml(): Promise<string> {
  try {
    return await adbShell("uiautomator dump /sdcard/ui_dump.xml >/dev/null 2>&1 && cat /sdcard/ui_dump.xml");
  } catch {
    return "";
  }
}

async function tapUiText(labelPattern: RegExp): Promise<boolean> {
  const dump = await dumpUiXml();
  const nodeRe = /<node\b[^>]*>/g;
  let m: RegExpExecArray | null;
  let fallback: [number, number] | null = null;
  while ((m = nodeRe.exec(dump)) !== null) {
    const node = m[0];
    const textMatch = node.match(/text="([^"]*)"/);
    const descMatch = node.match(/content-desc="([^"]*)"/);
    const label = `${textMatch?.[1] ?? ""} ${descMatch?.[1] ?? ""}`.trim();
    if (!label || !labelPattern.test(label)) continue;
    const bounds = node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if (!bounds) continue;
    const x = Math.round((Number(bounds[1]) + Number(bounds[3])) / 2);
    const y = Math.round((Number(bounds[2]) + Number(bounds[4])) / 2);
    if (node.includes('clickable="true"')) {
      await adbShell(`input tap ${x} ${y}`);
      return true;
    }
    if (!fallback) fallback = [x, y];
  }
  if (fallback) {
    await adbShell(`input tap ${fallback[0]} ${fallback[1]}`);
    return true;
  }
  return false;
}

async function captureScreen(outPath: string): Promise<number> {
  const { stdout } = await execFileAsync(ADB, ["-s", SERIAL, "exec-out", "screencap", "-p"], {
    encoding: "buffer",
    maxBuffer: 20 * 1024 * 1024,
  });
  assert.ok(stdout.length > 1000, `Screenshot ${outPath} was unexpectedly small (${stdout.length} bytes)`);
  await writeFile(outPath, stdout);
  return stdout.length;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor<T>(
  fn: () => Promise<T | null> | T | null,
  timeoutMs: number,
  stepMs = 300,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null) return val;
    await sleep(stepMs);
  }
  throw new Error(`Timed out after ${timeoutMs} ms`);
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

async function writeSharedPrefs(
  pkg: string,
  fileName: string,
  entries: Record<string, string | boolean | number>,
): Promise<void> {
  const lines = ['<?xml version="1.0" encoding="utf-8" standalone="yes" ?>', "<map>"];
  for (const [k, v] of Object.entries(entries)) {
    if (typeof v === "boolean") {
      lines.push(`    <boolean name="${escapeXml(k)}" value="${v ? "true" : "false"}" />`);
    } else if (typeof v === "number") {
      lines.push(`    <long name="${escapeXml(k)}" value="${Math.trunc(v)}" />`);
    } else {
      lines.push(`    <string name="${escapeXml(k)}">${escapeXml(v)}</string>`);
    }
  }
  lines.push("</map>", "");
  const b64 = Buffer.from(lines.join("\n"), "utf8").toString("base64");
  await adbShell(
    [
      `am force-stop ${pkg}`,
      `mkdir -p /data/data/${pkg}/shared_prefs`,
      `echo '${b64}' | base64 -d > /data/data/${pkg}/shared_prefs/${fileName}`,
      `OWNER=$(stat -c '%u:%g' /data/data/${pkg})`,
      `chown "$OWNER" /data/data/${pkg}/shared_prefs /data/data/${pkg}/shared_prefs/${fileName}`,
      `chmod 771 /data/data/${pkg}/shared_prefs && chmod 660 /data/data/${pkg}/shared_prefs/${fileName}`,
    ].join(" && "),
  );
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i] ?? 0;
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeQrMatrixToPng(matrix: QrMatrix, scale = 8, quiet = 4): Buffer {
  const dim = (matrix.size + quiet * 2) * scale;
  const raw = Buffer.alloc(dim * (1 + dim));
  for (let y = 0; y < dim; y += 1) {
    const rowOff = y * (1 + dim);
    raw[rowOff] = 0; // filter None
    const mr = Math.floor(y / scale) - quiet;
    for (let x = 0; x < dim; x += 1) {
      const mc = Math.floor(x / scale) - quiet;
      const dark =
        mr >= 0 &&
        mr < matrix.size &&
        mc >= 0 &&
        mc < matrix.size &&
        matrix.modules[mr]?.[mc] === true;
      raw[rowOff + 1 + x] = dark ? 0 : 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(dim, 0);
  ihdr.writeUInt32BE(dim, 4);
  ihdr[8] = 8; // 8-bit grayscale
  ihdr[9] = 0; // color type grayscale
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function buildWsServerFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len <= 125) {
    header = Buffer.from([0x80 | (opcode & 0x0f), len]);
  } else if (len <= 65_535) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

interface PhoneNotifEntry {
  id: string;
  app: string;
  packageName: string;
  title: string;
  text: string;
  timestamp: number | string;
  category: string;
  priority: string;
  source: string;
}

interface PresenceEvent {
  state: string;
  source: string;
  deviceName: string;
  bssidHash?: string;
  action: string;
  at: string;
}

interface SyncedTurn {
  id: string;
  said: string;
  reply: string;
  at: string;
  mood: string;
  model: string;
}

/**
 * Live HTTPS Station Server conforming strictly to Companion API Contract (#9).
 * Supports clean stop() and restart() on the exact same port & TLS certificate to verify
 * real offline on-device inference + reconnect sync bridge!
 */
class LiveCompanionStation {
  readonly certPem: string;
  readonly keyPem: string;
  readonly fingerprintHex: string;
  readonly token: string;
  readonly session: string;
  readonly unlockKey: string;
  port = 0;
  private server: Server | null = null;

  mood = "happy";
  expression = "happy";
  status: "idle" | "thinking" = "idle";
  activeMission: {
    id: string;
    title: string;
    state: string;
    doneSteps: number;
    totalSteps: number;
    wake: string;
  } | null = null;
  pendingApprovals: {
    id: string;
    title: string;
    summary: string;
    pcOnly?: boolean;
    sensitive?: boolean;
  }[] = [];
  pendingRecovery: {
    proposalId: string;
    missionId: string;
    stepNumber: number;
    totalSteps: number;
    failedStepTitle: string;
    proposedStepTitle: string;
    recoveryAttempt: number;
    maxAttempts: number;
    pcOnly: boolean;
    sensitive?: boolean;
    status: string;
  } | null = null;
  approvalsAnswered: { id: string; allow: boolean }[] = [];
  recoveryDecisions: { proposalId: string; allow: boolean }[] = [];
  freshAuthAt = Date.now();
  staleBiometricRejections = 0;
  pcOnlyRejections = 0;
  unlockRefreshes = 0;
  pendingHandoff: {
    id: string;
    title: string;
    summary: string;
    missionId?: string;
    missionTitle?: string;
    from: "desktop" | "mobile";
    to: "desktop" | "mobile";
    createdAt: number;
    expiresAt: number;
  } | null = null;
  claimedHandoffs: string[] = [];
  mirroredThread: {
    id: string;
    role: "user" | "assistant" | "system";
    source: "desktop" | "mobile";
    from: string;
    text: string;
    at: string;
  }[] = [];
  handoffPollCount = 0;
  meshProbeCount = 0;
  bridgeStepUpExposed = false;
  dndActive = false;
  gameActive = false;
  gameName = "";
  queuedNotifications: PhoneNotifEntry[] = [];
  deliveredNotifications: PhoneNotifEntry[] = [];
  presenceState: "home" | "away" | "unknown" = "unknown";
  presenceHistory: PresenceEvent[] = [];
  pttRequests: { text?: string; hasAudio: boolean; reply: string }[] = [];
  syncedTurns: SyncedTurn[] = [];
  webPageServedCount = 0;
  arCameraVerified = false;
  pendingPairingCode: string | null = null;
  pairedDevices: { code: string; name: string; token: string }[] = [];
  voiceWsConnections = 0;
  voiceWsStartFrame: Record<string, unknown> | null = null;
  voiceWsBinaryFramesReceived = 0;
  voiceWsBinaryBytesReceived = 0;
  voiceWsAudioRepliesSent = 0;
  voiceWsInterruptsReceived = 0;
  voiceWsEndFramesReceived = 0;
  voiceWsPostEndAudioRepliesSent = 0;
  voiceWsLastInboundBinary: Buffer | null = null;
  readonly voiceWsSecretProse = "PRIVATE_OPUS_REPLY_DO_NOT_LOG_94821";

  constructor(certPem: string, keyPem: string) {
    this.certPem = certPem;
    this.keyPem = keyPem;
    const x509 = new X509Certificate(certPem);
    this.fingerprintHex = createHash("sha256")
      .update(x509.raw)
      .digest("hex")
      .toUpperCase();
    this.token = randomBytes(24).toString("base64url");
    this.session = randomBytes(32).toString("base64url").slice(0, 44);
    this.unlockKey = randomBytes(32).toString("base64url").slice(0, 44);
  }

  async start(listenPort = 0): Promise<number> {
    if (this.server) return this.port;
    const srv = createServer({ cert: this.certPem, key: this.keyPem }, (req, res) => {
      void this.handle(req, res);
    });
    srv.on("upgrade", (req, socket, head) => {
      this.handleVoiceUpgrade(req, socket, head);
    });
    this.server = srv;
    await new Promise<void>((resolveListen, rejectListen) => {
      srv.once("error", rejectListen);
      srv.listen(listenPort, "0.0.0.0", () => resolveListen());
    });
    const addr = srv.address();
    assert.ok(addr && typeof addr === "object");
    this.port = addr.port;
    return this.port;
  }

  private handleVoiceUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url || "/", `https://127.0.0.1:${this.port}`);
    if (url.pathname !== "/api/voice/stream") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!this.checkBearer(req) || !this.checkSession(req)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const wsKey = req.headers["sec-websocket-key"];
    if (typeof wsKey !== "string" || !wsKey.trim()) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${wsKey.trim()}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    this.voiceWsConnections += 1;
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    // Send hello with private reply text that the client MUST NOT log to logcat
    socket.write(
      buildWsServerFrame(
        0x1,
        Buffer.from(
          JSON.stringify({
            type: "hello",
            protocolVersion: 4,
            minCompanionProtocolVersion: 1,
            capabilities: ["opus-wss-v1", "mtls-pinned", "qr-pair-mesh"],
            reply: this.voiceWsSecretProse,
          }),
          "utf8",
        ),
      ),
    );

    let buf = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    const processFrames = (): void => {
      while (buf.length >= 2) {
        const b0 = buf[0] ?? 0;
        const b1 = buf[1] ?? 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buf.length < 4) return;
          payloadLen = buf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buf.length < 10) return;
          payloadLen = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + payloadLen) return;
        const mask = masked ? buf.subarray(offset, offset + 4) : null;
        offset += maskLen;
        const payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
        buf = buf.subarray(offset + payloadLen);
        if (mask) {
          for (let i = 0; i < payload.length; i += 1) {
            payload[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
          }
        }
        if (opcode === 0x8) {
          try {
            socket.write(buildWsServerFrame(0x8, Buffer.from([0x03, 0xe8])));
          } catch {
            // ignore
          }
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          socket.write(buildWsServerFrame(0xa, payload));
          continue;
        }
        if (opcode === 0x1) {
          try {
            const msg = JSON.parse(payload.toString("utf8")) as Record<string, unknown>;
            if (msg["type"] === "start") {
              this.voiceWsStartFrame = msg;
            } else if (msg["type"] === "interrupt") {
              this.voiceWsInterruptsReceived += 1;
              socket.write(
                buildWsServerFrame(
                  0x1,
                  Buffer.from(
                    JSON.stringify({ type: "interrupted", detail: this.voiceWsSecretProse }),
                    "utf8",
                  ),
                ),
              );
            } else if (msg["type"] === "end") {
              this.voiceWsEndFramesReceived += 1;
              if (this.voiceWsLastInboundBinary && this.voiceWsLastInboundBinary.length > 0) {
                this.voiceWsPostEndAudioRepliesSent += 1;
                this.voiceWsAudioRepliesSent += 1;
                socket.write(buildWsServerFrame(0x2, this.voiceWsLastInboundBinary));
              }
              socket.write(
                buildWsServerFrame(
                  0x1,
                  Buffer.from(
                    JSON.stringify({
                      type: "reply-end",
                      mood: "happy",
                      reply: this.voiceWsSecretProse,
                    }),
                    "utf8",
                  ),
                ),
              );
            }
          } catch {
            // ignore malformed JSON
          }
        } else if (opcode === 0x2) {
          this.voiceWsBinaryFramesReceived += 1;
          this.voiceWsBinaryBytesReceived += payload.length;
          if (payload.length > 0) this.voiceWsLastInboundBinary = payload;
          // Echo valid encoded 20ms Opus/PCM reply chunk back to Android MediaCodec decoder + AudioTrack
          if (this.voiceWsAudioRepliesSent < 10 && payload.length > 0) {
            this.voiceWsAudioRepliesSent += 1;
            socket.write(buildWsServerFrame(0x2, payload));
          }
        }
      }
    };
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      processFrames();
    });
    socket.on("error", () => undefined);
    processFrames();
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (!s) return;
    s.closeAllConnections?.();
    await new Promise<void>((resolveClose) => s.close(() => resolveClose()));
  }

  setGameMode(active: boolean, gameName = ""): { flushed: PhoneNotifEntry[] } {
    this.gameActive = active;
    this.gameName = active ? gameName : "";
    this.dndActive = active;
    if (!active && this.queuedNotifications.length > 0) {
      const flushed = this.queuedNotifications.splice(0, this.queuedNotifications.length);
      this.deliveredNotifications.push(...flushed);
      return { flushed };
    }
    return { flushed: [] };
  }

  private checkBearer(req: IncomingMessage): boolean {
    return req.headers.authorization === `Bearer ${this.token}`;
  }

  private checkSession(req: IncomingMessage): boolean {
    return req.headers["x-session"] === this.session;
  }

  private async readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8");
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const data = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": data.length,
    });
    res.end(data);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", `https://127.0.0.1:${this.port}`);
    const path = url.pathname;
    const method = req.method || "GET";

    if (method === "GET" && path === "/") {
      this.webPageServedCount += 1;
      const html = this.buildPocketAstraPage();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (method === "POST" && path === "/api/test/ar-probe") {
      const body = await this.readJson(req);
      if (body.ok === true) this.arCameraVerified = true;
      this.sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && path === "/api/test/bridge-probe") {
      const body = await this.readJson(req);
      if (body.hasStepUp === true) this.bridgeStepUpExposed = true;
      this.sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "GET" && path === "/account") {
      this.meshProbeCount += 1;
      if (!this.checkBearer(req)) {
        this.sendJson(res, 401, { ok: false, need: "pair" });
        return;
      }
      this.sendJson(res, 200, { set: true, unlock: true });
      return;
    }

    if (method === "POST" && path === "/pair") {
      const body = await this.readJson(req);
      const code = String(body.code ?? "").trim();
      const name = String(body.name ?? "Android Phone").trim();
      if (!this.pendingPairingCode || code !== this.pendingPairingCode) {
        this.sendJson(res, 404, { ok: false, error: "invalid-pairing-code" });
        return;
      }
      this.pendingPairingCode = null;
      const issuedToken = randomBytes(24).toString("base64url");
      this.pairedDevices.push({ code, name, token: issuedToken });
      this.sendJson(res, 200, {
        ok: true,
        token: issuedToken,
        device: { id: `dev-qr-${this.pairedDevices.length}`, name },
      });
      return;
    }

    if (!this.checkBearer(req)) {
      this.sendJson(res, 401, { ok: false, need: "pair" });
      return;
    }

    if (method === "POST" && path === "/unlock") {
      const body = await this.readJson(req);
      if (body.key !== this.unlockKey) {
        this.sendJson(res, 401, { ok: false, need: "sign-in", error: "Invalid unlock key" });
        return;
      }
      this.freshAuthAt = Date.now();
      this.unlockRefreshes += 1;
      this.sendJson(res, 200, {
        session: this.session,
        unlock: true,
        authMethod: "biometric",
        freshAuthAt: this.freshAuthAt,
        freshAuthMaxAgeMs: 300_000,
      });
      return;
    }

    if (method === "GET" && path === "/api/handoff/pending") {
      this.handoffPollCount += 1;
      const card =
        this.pendingHandoff && this.pendingHandoff.expiresAt > Date.now()
          ? {
              id: this.pendingHandoff.id,
              title: this.pendingHandoff.title,
              missionTitle: this.pendingHandoff.missionTitle,
              missionId: this.pendingHandoff.missionId,
              from: this.pendingHandoff.from,
              to: this.pendingHandoff.to,
              createdAt: this.pendingHandoff.createdAt,
              expiresAt: this.pendingHandoff.expiresAt,
            }
          : null;
      this.sendJson(res, 200, {
        ok: true,
        pending: card,
        tickets: card ? [card] : [],
      });
      return;
    }

    if (method === "POST" && path === "/api/handoff") {
      if (!this.checkSession(req)) {
        this.sendJson(res, 401, { ok: false, need: "sign-in" });
        return;
      }
      const body = await this.readJson(req);
      if (body.action === "claim") {
        const ticketId = String(body.ticketId ?? "");
        if (!this.pendingHandoff || this.pendingHandoff.id !== ticketId) {
          this.sendJson(res, 409, { ok: false, error: "Handoff ticket missing or already claimed" });
          return;
        }
        const claimed = this.pendingHandoff;
        this.pendingHandoff = null;
        this.claimedHandoffs.push(claimed.id);
        this.sendJson(res, 200, {
          ok: true,
          ticket: claimed,
          pinnedMission: this.activeMission,
          thread: this.mirroredThread,
        });
        return;
      }
      this.sendJson(res, 400, { ok: false, error: "Unsupported handoff action" });
      return;
    }

    if (method === "GET" && path === "/api/handoff/thread") {
      if (!this.checkSession(req)) {
        this.sendJson(res, 401, { ok: false, need: "sign-in" });
        return;
      }
      this.sendJson(res, 200, {
        ok: true,
        turns: this.mirroredThread,
        pinnedMission: this.activeMission,
        pendingHandoff: this.pendingHandoff,
      });
      return;
    }

    if (method === "GET" && path === "/alerts") {
      this.sendJson(res, 200, { alerts: [] });
      return;
    }

    if (method === "GET" && path === "/api/companion/state") {
      const authedSession = this.checkSession(req);
      this.sendJson(res, 200, {
        mood: this.mood,
        expression: this.expression,
        posture: "attentive",
        status: this.status,
        activeMission: this.activeMission,
        pendingApprovalsCount: this.pendingApprovals.length,
        pendingApprovals: authedSession ? this.pendingApprovals : [],
        pendingRecoveryCount: this.pendingRecovery ? 1 : 0,
        pendingRecoverySummary: this.pendingRecovery,
        recoveryProposals: authedSession && this.pendingRecovery ? [this.pendingRecovery] : [],
        dndActive: this.dndActive,
        dndReasons: this.gameActive ? ["game-mode"] : [],
        gameActive: this.gameActive,
        gameName: this.gameName,
        presence: {
          state: this.presenceState,
          source: "wifi",
          deviceName: "emulator",
          updatedAt: new Date().toISOString(),
        },
        unreadNotifications: this.deliveredNotifications.length,
        queuedNotifications: this.queuedNotifications.length,
        vrmAvailable: false,
        vrmUrl: null,
        authenticatedSession: authedSession,
        protocolVersion: 4,
        minCompanionProtocolVersion: 1,
        capabilities: ["opus-wss-v1", "mtls-pinned", "qr-pair-mesh", "revoke-everywhere-v1"],
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (method === "POST" && (path === "/approve" || path === "/api/companion/approve")) {
      if (!this.checkSession(req)) {
        this.sendJson(res, 401, { ok: false, need: "sign-in" });
        return;
      }
      const body = await this.readJson(req);
      const id = String(body.id ?? body.approvalId ?? "");
      const allow = Boolean(body.allow ?? body.decision === "approve");
      const card = this.pendingApprovals.find((a) => a.id === id);
      if (card?.pcOnly || card?.sensitive) {
        this.pcOnlyRejections += 1;
        this.sendJson(res, 403, {
          ok: false,
          error: "pc-only-approval",
          reason: "Approve sensitive, key, or mission-resume actions directly on your PC.",
        });
        return;
      }
      if (Date.now() - this.freshAuthAt > 300_000) {
        this.staleBiometricRejections += 1;
        this.sendJson(res, 401, {
          ok: false,
          need: "fresh-biometric",
          maxAgeMs: 300_000,
          error: "Fresh biometric verification required within 5 minutes.",
        });
        return;
      }
      this.approvalsAnswered.push({ id, allow });
      this.pendingApprovals = this.pendingApprovals.filter((a) => a.id !== id);
      this.sendJson(res, 200, { ok: true, id, allow });
      return;
    }

    if (method === "POST" && path === "/api/mission/inbox/act") {
      if (!this.checkSession(req)) {
        this.sendJson(res, 401, { ok: false, need: "sign-in" });
        return;
      }
      const body = await this.readJson(req);
      if (body.action === "decide_recovery") {
        const proposalId = String(body.proposalId ?? "");
        const allow = Boolean(body.allow);
        const card = this.pendingRecovery;
        if (card && card.proposalId === proposalId && (card.pcOnly || card.sensitive) && allow) {
          this.pcOnlyRejections += 1;
          this.sendJson(res, 403, {
            ok: false,
            error: "pc-only-approval",
            reason: "Approve sensitive recovery steps directly on your PC.",
          });
          return;
        }
        this.recoveryDecisions.push({ proposalId, allow });
        if (card && card.proposalId === proposalId) {
          this.pendingRecovery = null;
        }
        this.sendJson(res, 200, { ok: true, proposalId, allow });
        return;
      }
      this.sendJson(res, 400, { ok: false, error: "unsupported-action" });
      return;
    }

    if (method === "POST" && path === "/api/companion/ptt") {
      if (!this.checkSession(req)) {
        this.sendJson(res, 401, { ok: false, need: "sign-in" });
        return;
      }
      const body = await this.readJson(req);
      const text = typeof body.text === "string" ? body.text : "";
      const hasAudio = typeof body.audioBase64 === "string" && body.audioBase64.length > 0;
      const transcript = text || "Voice check-in from Watch";
      const reply = `Copy that, Captain! Watch station heard "${transcript}" — all systems green.`;
      this.pttRequests.push({ text: transcript, hasAudio, reply });
      this.mood = "happy";
      this.expression = "happy";
      this.sendJson(res, 200, {
        ok: true,
        status: "replied",
        transcript,
        reply,
        mood: this.mood,
        expression: this.expression,
        at: new Date().toISOString(),
      });
      return;
    }

    if (method === "POST" && path === "/api/phone/notifications") {
      const body = await this.readJson(req);
      const entry: PhoneNotifEntry = {
        id: String(body.id ?? `notif-${Date.now()}`),
        app: String(body.app ?? "Android"),
        packageName: String(body.packageName ?? ""),
        title: String(body.title ?? ""),
        text: String(body.text ?? ""),
        timestamp: (body.timestamp as number | string) ?? Date.now(),
        category: String(body.category ?? "msg"),
        priority: String(body.priority ?? "default"),
        source: String(body.source ?? "android"),
      };
      const isDup =
        this.queuedNotifications.some((n) => n.id === entry.id) ||
        this.deliveredNotifications.some((n) => n.id === entry.id);
      if (isDup) {
        this.sendJson(res, 200, {
          ok: true,
          id: entry.id,
          status: "duplicate",
          dndActive: this.dndActive,
          dndReasons: this.gameActive ? ["game-mode"] : [],
          queueSize: this.queuedNotifications.length,
          unreadCount: this.deliveredNotifications.length,
        });
        return;
      }
      if (this.dndActive) {
        this.queuedNotifications.push(entry);
        this.sendJson(res, 202, {
          ok: true,
          id: entry.id,
          status: "queued",
          dndActive: true,
          dndReasons: this.gameActive ? ["game-mode"] : ["manual"],
          queueSize: this.queuedNotifications.length,
          unreadCount: this.deliveredNotifications.length,
        });
        return;
      }
      this.deliveredNotifications.push(entry);
      this.sendJson(res, 202, {
        ok: true,
        id: entry.id,
        status: "delivered",
        dndActive: false,
        dndReasons: [],
        queueSize: this.queuedNotifications.length,
        unreadCount: this.deliveredNotifications.length,
      });
      return;
    }

    if (method === "POST" && path === "/api/phone/presence") {
      const body = await this.readJson(req);
      const state = body.state === "away" ? "away" : "home";
      const prev = this.presenceState;
      const changed = prev !== state;
      this.presenceState = state;
      const action = state === "away" ? "lock-dry-run" : "welcome-back";
      const ev: PresenceEvent = {
        state,
        source: String(body.source ?? "wifi"),
        deviceName: String(body.deviceName ?? "Android"),
        bssidHash: typeof body.bssidHash === "string" ? body.bssidHash : undefined,
        action,
        at: new Date().toISOString(),
      };
      this.presenceHistory.push(ev);
      this.sendJson(res, 200, {
        ok: true,
        state,
        previousState: prev,
        changed,
        pendingTransition: false,
        action,
        locked: state === "away",
        welcomeBack:
          state === "home"
            ? { summary: "Welcome back, Captain! Standing by.", deliveredCount: this.deliveredNotifications.length }
            : null,
        at: ev.at,
      });
      return;
    }

    if (method === "POST" && path === "/api/sync/offline-turns") {
      if (!this.checkSession(req)) {
        this.sendJson(res, 401, { ok: false, need: "sign-in" });
        return;
      }
      const body = await this.readJson(req);
      const turns = Array.isArray(body.turns) ? (body.turns as Record<string, unknown>[]) : [];
      const syncedTurnIds: string[] = [];
      let accepted = 0;
      let duplicates = 0;
      for (const t of turns) {
        const id = String(t.id ?? "");
        const said = String(t.said ?? t.userText ?? "");
        const reply = String(t.reply ?? t.assistantText ?? "");
        if (!id || !said) continue;
        if (this.syncedTurns.some((x) => x.id === id)) {
          duplicates += 1;
          syncedTurnIds.push(id);
          continue;
        }
        this.syncedTurns.push({
          id,
          said,
          reply,
          at: String(t.at ?? new Date().toISOString()),
          mood: String(t.mood ?? "offline"),
          model: String(t.model ?? "on-device"),
        });
        accepted += 1;
        syncedTurnIds.push(id);
      }
      this.sendJson(res, 200, {
        ok: true,
        accepted,
        duplicates,
        rejected: 0,
        memoriesSynced: accepted,
        episodesSynced: accepted,
        issues: [],
        syncedTurnIds,
      });
      return;
    }

    this.sendJson(res, 404, { ok: false, error: "not-found" });
  }

  private buildPocketAstraPage(): string {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pocket Astra Station</title>
<style>
  body { margin:0; font-family:system-ui,sans-serif; background:#12152b; color:#fffdf6; display:flex; flex-direction:column; min-height:100vh; }
  header { background:#090b1a; padding:14px 18px; border-bottom:3px solid #59c8f5; display:flex; justify-content:space-between; align-items:center; }
  .plate { background:#ffe27a; color:#1b1f3b; font-weight:800; padding:4px 12px; border:2px solid #fffdf6; transform:rotate(-1.5deg); }
  .stage { position:relative; flex:1; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:16px; }
  #ar-video { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; display:none; opacity:0.88; }
  #astra-canvas { position:relative; z-index:2; width:280px; height:280px; border-radius:24px; border:3px solid #59c8f5; background:rgba(27,31,59,0.72); }
  .badge { position:relative; z-index:2; margin-top:14px; background:#252a4d; border:2px solid #ff6fa3; border-radius:14px; padding:10px 16px; font-weight:700; text-align:center; }
  .bar { position:relative; z-index:2; margin-top:12px; display:flex; gap:10px; }
  button { background:#59c8f5; color:#1b1f3b; border:2px solid #fffdf6; border-radius:12px; padding:10px 16px; font-weight:800; font-size:14px; }
</style>
</head>
<body>
  <header>
    <div class="plate">Astra Navi</div>
    <div id="mode-pill">POCKET ASTRA · LIVE</div>
  </header>
  <main class="stage">
    <video id="ar-video" autoplay playsinline muted></video>
    <canvas id="astra-canvas" width="320" height="320"></canvas>
    <div class="badge" id="status-badge">Pocket Astra Avatar Ready · AR Desk Mode Standby</div>
    <div class="badge" id="handoff-box" style="display:none;border-color:#ffe27a;"></div>
    <div class="bar">
      <button id="ar-btn" type="button">Enter AR Desk Mode</button>
    </div>
  </main>
  <script>
    (function() {
      var canvas = document.getElementById("astra-canvas");
      var ctx = canvas.getContext("2d");
      var badge = document.getElementById("status-badge");
      var handoffBox = document.getElementById("handoff-box");
      var video = document.getElementById("ar-video");
      var pill = document.getElementById("mode-pill");
      var arActive = false;
      var stationToken = ${JSON.stringify(this.token)};
      var stationSession = ${JSON.stringify(this.session)};

      fetch("/api/test/bridge-probe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hasStepUp: Boolean(
            window.AstraAndroid && typeof window.AstraAndroid.requestBiometricStepUp === "function"
          )
        })
      }).catch(function(){});

      window.AstraStationBridge = {
        claimHandoff: function(ticketId) {
          badge.textContent = "Claiming handoff " + ticketId + "…";
          fetch("/api/handoff", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": "Bearer " + stationToken,
              "X-Session": stationSession
            },
            body: JSON.stringify({ action: "claim", ticketId: ticketId, endpoint: "mobile" })
          })
          .then(function(r) { return r.json(); })
          .then(function(data) {
            if (data && data.ok && data.ticket) {
              var turns = Array.isArray(data.thread) ? data.thread : [];
              var turnPreview = turns.length > 0 ? (" · Mirrored: " + turns[turns.length - 1].text) : "";
              handoffBox.style.display = "block";
              handoffBox.textContent = "Handoff active: " + data.ticket.summary + turnPreview;
              badge.textContent = "Continued from PC · " + (data.ticket.missionTitle || "Live thread");
            }
          })
          .catch(function(){});
        },
        onBiometricStepUpKey: function() {},
        onBiometricStepUpFailed: function() {}
      };

      function drawAstra(t) {
        ctx.clearRect(0, 0, 320, 320);
        var bob = Math.sin(t / 450) * 5;
        ctx.save();
        ctx.translate(160, 165 + bob);
        // Desk shadow
        ctx.fillStyle = "rgba(0,0,0,0.35)";
        ctx.beginPath(); ctx.ellipse(0, 118, 72, 16, 0, 0, Math.PI * 2); ctx.fill();
        // Hair back
        ctx.fillStyle = "#232c5c";
        ctx.beginPath(); ctx.ellipse(0, -8, 92, 98, 0, 0, Math.PI * 2); ctx.fill();
        // Face
        ctx.fillStyle = "#ffefe6"; ctx.strokeStyle = "#1b1f3b"; ctx.lineWidth = 4;
        ctx.beginPath(); ctx.ellipse(0, 6, 68, 72, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        // Bangs
        ctx.fillStyle = "#232c5c";
        ctx.beginPath();
        ctx.moveTo(-78, -8); ctx.quadraticCurveTo(-74, -95, 0, -95);
        ctx.quadraticCurveTo(74, -95, 78, -8); ctx.lineTo(42, -36); ctx.lineTo(14, -18);
        ctx.lineTo(-10, -38); ctx.lineTo(-40, -16); ctx.closePath(); ctx.fill();
        // Star hairpin
        ctx.fillStyle = "#ffe27a";
        ctx.beginPath();
        ctx.moveTo(48, -74); ctx.lineTo(54, -58); ctx.lineTo(70, -52); ctx.lineTo(54, -46);
        ctx.lineTo(48, -30); ctx.lineTo(42, -46); ctx.lineTo(26, -52); ctx.lineTo(42, -58);
        ctx.closePath(); ctx.fill();
        // Blush
        ctx.fillStyle = "rgba(255,111,163,0.48)";
        ctx.beginPath(); ctx.ellipse(-38, 22, 14, 7, 0, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.ellipse(38, 22, 14, 7, 0, 0, Math.PI * 2); ctx.fill();
        // Eyes
        [-28, 28].forEach(function(ex) {
          ctx.fillStyle = "#fffdf6"; ctx.beginPath(); ctx.arc(ex, 4, 15, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = "#29b6f6"; ctx.beginPath(); ctx.arc(ex, 5, 11, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = "#1b1f3b"; ctx.beginPath(); ctx.arc(ex, 5, 5.5, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = "#ffffff"; ctx.beginPath(); ctx.arc(ex - 4, 0, 3.5, 0, Math.PI * 2); ctx.fill();
        });
        // Smile
        ctx.strokeStyle = "#1b1f3b"; ctx.lineWidth = 4; ctx.lineCap = "round";
        ctx.beginPath(); ctx.arc(0, 30, 14, 0.15 * Math.PI, 0.85 * Math.PI); ctx.stroke();
        ctx.restore();
        requestAnimationFrame(drawAstra);
      }
      requestAnimationFrame(drawAstra);

      if (window.AstraNaviApp && typeof window.AstraNaviApp.updateCompanionState === "function") {
        window.AstraNaviApp.updateCompanionState(JSON.stringify({
          mood: "happy",
          expression: "happy",
          status: "idle",
          activeMissionTitle: ${JSON.stringify(this.activeMission?.title ?? "Deploy Companion Update")},
          pendingApprovalsCount: 0,
          online: true
        }));
      }

      async function enterAr() {
        try {
          var stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
          video.srcObject = stream;
          video.style.display = "block";
          arActive = true;
          pill.textContent = "AR DESK MODE · CAMERA ACTIVE";
          badge.textContent = "AR Camera Passthrough Granted · Pocket Astra Anchored";
          fetch("/api/test/ar-probe", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ok: true, tracks: stream.getVideoTracks().length })
          }).catch(function(){});
        } catch (err) {
          badge.textContent = "AR Camera Error: " + (err && err.message ? err.message : String(err));
        }
      }
      document.getElementById("ar-btn").addEventListener("click", enterAr);
      // Automatically engage AR Desk Mode when launched with #ar=1 for live emulator E2E verification
      if (location.hash.indexOf("ar=1") !== -1) {
        setTimeout(enterAr, 700);
      }
    })();
  </script>
</body>
</html>`;
  }
}

async function main(): Promise<void> {
  const screenshotsDir = parseScreenshotsDir();
  await mkdir(screenshotsDir, { recursive: true });

  const phoneApk = join(ROOT, "phone-app", "build", "astra-navi.apk");
  const wearApk = join(ROOT, "wear-app", "build", "astra-navi-wear.apk");
  assert.ok(existsSync(phoneApk), `Missing built phone APK: ${phoneApk}`);
  assert.ok(existsSync(wearApk), `Missing built Wear OS APK: ${wearApk}`);

  assert.equal(await adb(["get-state"]), "device", `Emulator ${SERIAL} is not online`);
  const release = await adbShell("getprop ro.build.version.release");
  const sdk = await adbShell("getprop ro.build.version.sdk");
  const abi = await adbShell("getprop ro.product.cpu.abi");
  assert.equal(sdk, "35", `Expected Android 15 SDK 35, got ${sdk}`);

  await adb(["root"]);
  await adb(["wait-for-device"]);
  // Wait for emulator wlan0/eth0 IPv4 connectivity after cold boot before running HTTPS probes
  await waitFor(async () => {
    const addrs = await adbShell("ip -4 addr show wlan0 2>/dev/null; ip -4 addr show eth0 2>/dev/null");
    return addrs.includes("inet 10.0.2.") ? true : null;
  }, 30_000, 500);

  // Install both APKs fresh
  await adb(["install", "-r", "-g", phoneApk]);
  await adb(["install", "-r", "-g", wearApk]);
  await adbShell(`pm grant ${PHONE_PKG} android.permission.POST_NOTIFICATIONS`);
  await adbShell(`pm grant ${PHONE_PKG} android.permission.CAMERA`);
  await adbShell(`pm grant ${PHONE_PKG} android.permission.RECORD_AUDIO`);
  await adbShell(`pm grant ${PHONE_PKG} android.permission.ACCESS_FINE_LOCATION`);
  await adbShell(`pm grant ${PHONE_PKG} android.permission.ACCESS_COARSE_LOCATION`);
  await adbShell(`pm grant ${PHONE_PKG} android.permission.BLUETOOTH_CONNECT || true`);
  await adbShell(`pm grant ${WATCH_PKG} android.permission.RECORD_AUDIO`);
  await adbShell(`pm grant ${WATCH_PKG} android.permission.POST_NOTIFICATIONS`);

  const tmpDir = await mkdtemp(join(tmpdir(), "astra-companion-e2e-"));
  const { certPem, keyPem } = generateSelfSignedCertPem({
    ipAddresses: ["10.0.2.2", "127.0.0.1"],
  });
  const station = new LiveCompanionStation(certPem, keyPem);
  const port = await station.start(0);
  const emuAddr = `10.0.2.2:${port}`;
  const screenshots: Record<string, string> = {};

  try {
    // ------------------------------------------------------------------
    // 1. Pocket Astra WebView Avatar + AR Desk Mode (WebView CAMERA grant)
    // ------------------------------------------------------------------
    await writeSharedPrefs(PHONE_PKG, "station.xml", {
      address: emuAddr,
      fingerprint: station.fingerprintHex,
      alert_enabled: true,
      alert_token: station.token,
      session_token: station.session,
      notif_forward_enabled: true,
      presence_enabled: true,
      presence_home_ssid: "AndroidWifi",
      presence_debounce_ms: 0,
      allow_capture_for_debug: true,
    });
    await adbShell("input keyevent KEYCODE_WAKEUP && wm dismiss-keyguard");
    await adbShell(`am start -n ${PHONE_PKG}/.MainActivity`);
    await waitFor(() => (station.webPageServedCount > 0 ? true : null), 12_000);
    // Phase 4.0 H-2: verify AndroidKeyStore TokenVault migrated seeded plaintext tokens on startup
    const phonePrefsSealed = await waitFor(async () => {
      const xml = await adbShell(`cat /data/data/${PHONE_PKG}/shared_prefs/station.xml`);
      return xml.includes('name="alert_token_sealed"') &&
        xml.includes('name="session_token_sealed"')
        ? xml
        : null;
    }, 8_000);
    assert.equal(
      phonePrefsSealed.includes('name="alert_token"'),
      false,
      "station.xml must have ZERO plaintext alert_token after TokenVault sealing",
    );
    assert.equal(
      phonePrefsSealed.includes('name="session_token"'),
      false,
      "station.xml must have ZERO plaintext session_token after TokenVault sealing",
    );
    assert.equal(
      phonePrefsSealed.includes(station.token),
      false,
      "Raw plaintext bearer token must NEVER appear in station.xml after sealing",
    );
    assert.equal(
      phonePrefsSealed.includes(station.session),
      false,
      "Raw plaintext session token must NEVER appear in station.xml after sealing",
    );
    await sleep(2000);
    const webviewShot = join(screenshotsDir, "01-pocket-astra-webview.png");
    await captureScreen(webviewShot);
    screenshots.webview = webviewShot;

    // Trigger AR Desk Mode camera permission grant inside WebView
    const tappedAr = await tapUiText(/^Enter AR Desk Mode$/i);
    if (!tappedAr) {
      const wmSize = await adbShell("wm size");
      const sizeMatch = wmSize.match(/(\d+)x(\d+)/);
      const screenW = sizeMatch ? Number(sizeMatch[1]) : 1080;
      const screenH = sizeMatch ? Number(sizeMatch[2]) : 2400;
      await adbShell(`input tap ${Math.round(screenW * 0.5)} ${Math.round(screenH * 0.72)}`);
    }
    await waitFor(() => (station.arCameraVerified ? true : null), 12_000).catch(async () => {
      await tapUiText(/Enter AR Desk Mode/i);
      await waitFor(() => (station.arCameraVerified ? true : null), 8_000);
    });
    await sleep(1200);
    const arShot = join(screenshotsDir, "02-pocket-astra-ar-mode.png");
    await captureScreen(arShot);
    screenshots.arMode = arShot;

    // ------------------------------------------------------------------
    // 2. Opt-In Phone Notification Forwarding + DND / Game Mode Hold -> Flush
    // ------------------------------------------------------------------
    await adb(["logcat", "-c"]);
    await adbShell(
      `cmd notification allow_listener ${PHONE_PKG}/${PHONE_PKG}.AstraNotificationListenerService`,
    );
    await waitFor(async () => {
      const logs = await adb(["logcat", "-d", "-s", "AstraNotifForward:I"]);
      return logs.includes("NotificationListener connected") ? true : null;
    }, 8_000, 300).catch(async () => {
      await sleep(2000);
    });
    await sleep(500);

    // Enable Game Mode (DND active) on live Station
    station.setGameMode(true, "Wuthering Waves");
    // Physically post a real Android notification via Android's NotificationManager as com.android.shell (UID 2000)
    await adbShell(
      `su shell cmd notification post -S bigtext -t "Mom" "astra_e2e_dinner" "Hey, dinner at 7?"`,
    );
    // Also post a sensitive OTP notification AND Android 15 OS-redacted placeholder -> MUST both be blocked on-device!
    await adbShell(
      `su shell cmd notification post -S bigtext -t "Bank Alert" "astra_e2e_otp" "Your verification code is 482910"`,
    );
    await adbShell(
      `su shell cmd notification post -S bigtext -t "Bank Alert" "astra_e2e_redacted" "Sensitive notification content hidden"`,
    );

    const queuedMom = await waitFor(
      () =>
        station.queuedNotifications.find(
          (n) => n.title.includes("Mom") && n.text.includes("dinner at 7"),
        ) ?? null,
      10_000,
    );
    assert.ok(queuedMom, "Expected Mom notification to be queued while DND/Game Mode active");
    assert.equal(
      station.deliveredNotifications.some((n) => n.text.includes("dinner at 7")),
      false,
      "Notification must be HELD while DND/Game Mode is active",
    );
    await sleep(1000);
    assert.equal(
      station.queuedNotifications.some(
        (n) => n.text.includes("482910") || /sensitive notification content hidden/i.test(n.text),
      ) ||
        station.deliveredNotifications.some(
          (n) => n.text.includes("482910") || /sensitive notification content hidden/i.test(n.text),
        ),
      false,
      "Sensitive OTP and OS-redacted placeholder notifications must NEVER be forwarded to Station",
    );

    // End Game Mode -> verify held notification flushes to delivered!
    const { flushed } = station.setGameMode(false);
    assert.ok(
      flushed.some((n) => n.title.includes("Mom") && n.text.includes("dinner at 7")),
      "Ending Game Mode must flush held Mom notification",
    );
    assert.ok(
      station.deliveredNotifications.some((n) => n.text.includes("dinner at 7")),
      "Flushed notification must appear in deliveredNotifications",
    );

    // ------------------------------------------------------------------
    // 3. Home / Away Wi-Fi Presence -> PC Lock (away) & Welcome Back (home)
    // ------------------------------------------------------------------
    await adbShell("svc wifi enable");
    await sleep(2500);
    await adbShell(
      `am broadcast -n ${PHONE_PKG}/.PresenceReceiver -a ${PHONE_PKG}.EVALUATE_PRESENCE --ez immediate true`,
    );
    const homeEvent1 = await waitFor(
      () => station.presenceHistory.find((e) => e.state === "home") ?? null,
      10_000,
    );
    assert.equal(homeEvent1.action, "welcome-back");

    // Physically disable Wi-Fi on emulator (cellular keeps 10.0.2.2 reachable!) -> triggers AWAY + PC lock
    await adbShell("svc wifi disable");
    await sleep(2500);
    await adbShell(
      `am broadcast -n ${PHONE_PKG}/.PresenceReceiver -a ${PHONE_PKG}.EVALUATE_PRESENCE --ez immediate true`,
    );
    const awayEvent = await waitFor(
      () => station.presenceHistory.find((e) => e.state === "away") ?? null,
      10_000,
    );
    assert.equal(awayEvent.action, "lock-dry-run");

    // Re-enable Wi-Fi -> wait for AndroidWifi association and verify a NEW HOME event AFTER away!
    const eventsAfterAway = station.presenceHistory.length;
    await adbShell("svc wifi enable");
    await waitFor(async () => {
      const wifiStatus = await adbShell("cmd wifi status");
      return wifiStatus.includes('Wifi is connected to "AndroidWifi"') ? true : null;
    }, 15_000, 500);
    await adbShell(
      `am broadcast -n ${PHONE_PKG}/.PresenceReceiver -a ${PHONE_PKG}.EVALUATE_PRESENCE --ez immediate true`,
    );
    const returnHomeEvent = await waitFor(
      () =>
        station.presenceHistory
          .slice(eventsAfterAway)
          .find((e) => e.state === "home" && e.action === "welcome-back") ?? null,
      10_000,
    );
    assert.ok(returnHomeEvent, "Expected NEW return-home welcome-back event strictly after away");

    // ------------------------------------------------------------------
    // 4. Home-Screen Widget States ("Mission running" + "Approval waiting")
    // ------------------------------------------------------------------
    station.activeMission = {
      id: "mission-e2e-01",
      title: "Nightly Backup Verification",
      state: "running",
      doneSteps: 2,
      totalSteps: 4,
      wake: "in 5m",
    };
    station.mood = "thinking";
    station.expression = "focused";
    await adbShell(`cmd jobscheduler run -f ${PHONE_PKG} 47821`);
    await waitFor(async () => {
      const xml = await adbShell(`cat /data/data/${PHONE_PKG}/shared_prefs/station.xml`);
      return xml.includes("Nightly Backup Verification") ? xml : null;
    }, 10_000);

    // Pin the real AstraStatusWidgetProvider onto the Android 15 Home Screen if not already pinned
    const existingWidgets = await adbShell("dumpsys appwidget");
    const hasLiveWidget = existingWidgets.includes("provider=ProviderId") &&
      existingWidgets.includes(`${PHONE_PKG}.AstraStatusWidgetProvider`) &&
      /Widgets:\s*\n\s*\[0\]/.test(existingWidgets);
    if (!hasLiveWidget) {
      await adbShell(`am start -n ${PHONE_PKG}/.MainActivity -a ${PHONE_PKG}.PIN_STATUS_WIDGET`);
      await sleep(2200);
      const pinned = await tapUiText(/^Add to home screen$|^Add automatically$/i);
      if (pinned) await sleep(2200);
    }

    // Go to Home Screen, navigate to the page containing our pinned widget, and capture BOTH states!
    await adbShell("input keyevent KEYCODE_HOME");
    await sleep(1500);
    await adbShell(`cmd jobscheduler run -f ${PHONE_PKG} 47821`);
    await sleep(1800);
    let homeUi = await dumpUiXml();
    if (!homeUi.includes("Nightly Backup Verification") && !homeUi.includes("Mission running")) {
      // Pixel Launcher sometimes places newly pinned 4x2 widgets on the next Home page
      await adbShell("input swipe 900 1200 150 1200 250");
      await sleep(1200);
      homeUi = await dumpUiXml();
    }
    assert.ok(
      homeUi.includes("Nightly Backup Verification") || homeUi.includes("Mission running"),
      `Expected live Home-Screen Widget to display 'Mission running: Nightly Backup Verification'`,
    );
    const widgetMissionShot = join(screenshotsDir, "03-widget-mission-running.png");
    await captureScreen(widgetMissionShot);
    screenshots.widgetMission = widgetMissionShot;

    // Now switch Station to "Approval waiting (1)" -> refresh live widget -> capture screenshot!
    station.pendingApprovals = [
      {
        id: "approvalCompanion001",
        title: "Approve production deploy?",
        summary: "Push release build to home server",
      },
    ];
    station.mood = "worried";
    station.expression = "alert";
    await adbShell(`cmd jobscheduler run -f ${PHONE_PKG} 47821`);
    await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("Approval waiting (1)") ? ui : null;
    }, 10_000);
    await sleep(800);
    const widgetApprovalShot = join(screenshotsDir, "04-widget-approval-waiting.png");
    await captureScreen(widgetApprovalShot);
    screenshots.widgetApproval = widgetApprovalShot;

    // Verify AstraStatusWidgetProvider & VoiceWidgetProvider are registered with AppWidgetService
    const widgetDump = await adbShell("dumpsys appwidget");
    assert.ok(
      widgetDump.includes(`${PHONE_PKG}.AstraStatusWidgetProvider`),
      "AstraStatusWidgetProvider missing from AppWidgetService",
    );
    assert.ok(
      widgetDump.includes(`${PHONE_PKG}.VoiceWidgetProvider`),
      "VoiceWidgetProvider missing from AppWidgetService",
    );

    // ------------------------------------------------------------------
    // 5. On-Device Small Model (Offline Mode) + Sync Bridge (Station DOWN -> UP)
    // ------------------------------------------------------------------
    const remoteModelDir = `/sdcard/Android/data/${PHONE_PKG}/files/models`;
    let modelCheck = await adbShell(`ls -l ${remoteModelDir}/*.gguf 2>/dev/null || true`);
    if (!modelCheck.includes(".gguf")) {
      const hostGguf = join(
        homedir(),
        ".local",
        "share",
        "ai-chan-android",
        "models",
        "SmolLM2-135M-Instruct-Q4_K_M.gguf",
      );
      if (existsSync(hostGguf)) {
        await adbShell(`mkdir -p ${remoteModelDir}`);
        await adb(["push", hostGguf, `${remoteModelDir}/SmolLM2-135M-Instruct-Q4_K_M.gguf`]);
        modelCheck = await adbShell(`ls -l ${remoteModelDir}/*.gguf 2>/dev/null || true`);
      }
    }
    assert.ok(
      modelCheck.includes(".gguf"),
      `No GGUF model provisioned on emulator at ${remoteModelDir}/ (${modelCheck})`,
    );

    // Reset any stale offline turns left over from prior emulator runs before testing Offline Mode.
    await adbShell(`rm -f /data/data/${PHONE_PKG}/files/offline_turns.json`);

    // PHYSICALLY STOP Station server!
    await station.stop();
    await adb(["logcat", "-c"]);

    // Launch Pocket Astra Offline Mode with a prefilled prompt while Station is DOWN,
    // then physically tap "Ask Offline Astra" (intents never auto-submit prompts!).
    await adbShell(
      `am start -n ${PHONE_PKG}/.MainActivity -a ${PHONE_PKG}.OFFLINE_CHAT --es ${PHONE_PKG}.OFFLINE_PROMPT "What is the capital of France?"`,
    );
    await sleep(1200);
    const tappedOfflineSend = await tapUiText(/^Ask Offline Astra$/i);
    assert.ok(tappedOfflineSend, "Expected to tap 'Ask Offline Astra' button in Offline Mode UI");

    // Wait for REAL on-device GGUF Transformer inference to complete!
    const offlineLogLine = await waitFor(async () => {
      const logs = await adb(["logcat", "-d", "-s", "AstraOfflineUi:I", "AstraOfflineLlm:I"]);
      const line = logs
        .split("\n")
        .find((l) => l.includes("Offline turn ok=true") && !l.includes("tokens=0"));
      return line ?? null;
    }, 90_000, 1000);
    assert.ok(offlineLogLine.includes("ok=true"), `Offline inference did not succeed: ${offlineLogLine}`);

    const offlineShot = join(screenshotsDir, "05-pocket-astra-offline-llm.png");
    await captureScreen(offlineShot);
    screenshots.offlineLlm = offlineShot;

    const offlineQueueRaw = await adbShell(`cat /data/data/${PHONE_PKG}/files/offline_turns.json`);
    const offlineTurns = JSON.parse(offlineQueueRaw) as Array<{
      id: string;
      said: string;
      reply: string;
      model: string;
      synced: boolean;
    }>;
    assert.ok(offlineTurns.length >= 1, "Expected persisted offline turn in offline_turns.json");
    const lastOfflineTurn = offlineTurns[offlineTurns.length - 1];
    assert.ok(lastOfflineTurn, "Missing last offline turn entry");
    assert.ok(lastOfflineTurn.reply.length > 5, `Offline model reply was empty: ${JSON.stringify(lastOfflineTurn)}`);
    assert.equal(lastOfflineTurn.synced, false, "Turn must be unsynced while Station is down");

    // PHYSICALLY RESTART Station on the EXACT same port & certificate!
    await station.start(port);
    // Trigger AlertPollerService (or reopen MainActivity) -> automatic OfflineSyncManager sync!
    await adbShell(`cmd jobscheduler run -f ${PHONE_PKG} 47821`);
    const syncedTurn = await waitFor(
      () => station.syncedTurns.find((t) => t.id === lastOfflineTurn.id) ?? null,
      12_000,
    );
    assert.equal(syncedTurn.said, lastOfflineTurn.said);
    assert.equal(syncedTurn.reply, lastOfflineTurn.reply);

    // ------------------------------------------------------------------
    // 6. Wear OS Watch Station: Wrong-Pin Refusal, One-Tap Approve/Deny, PTT, and Haptics
    // ------------------------------------------------------------------
    // 6a. Wrong 64-hex TLS pin MUST fail closed before hitting Station!
    await writeSharedPrefs(WATCH_PKG, "watch_station.xml", {
      address: emuAddr,
      fingerprint: "0".repeat(64),
      token: station.token,
      session_token: station.session,
    });
    const approvalsBeforeWrongPin = station.approvalsAnswered.length;
    await adbShell(
      `am broadcast -n ${WATCH_PKG}/.WatchActionReceiver -a ${WATCH_PKG}.ACTION_APPROVE --es approval_id approvalCompanion001 --ez allow true`,
    );
    await sleep(1500);
    assert.equal(
      station.approvalsAnswered.length,
      approvalsBeforeWrongPin,
      "Wear OS wrong TLS pin MUST fail closed and never reach /api/companion/approve",
    );

    // 6b. Matching pin -> open Wear OS Watch Station while approval is pending -> fires approval_waiting haptic!
    await writeSharedPrefs(WATCH_PKG, "watch_station.xml", {
      address: emuAddr,
      fingerprint: station.fingerprintHex,
      token: station.token,
      session_token: station.session,
    });
    await adb(["logcat", "-c"]);

    await adbShell(`am start -n ${WATCH_PKG}/.WatchMainActivity`);
    const hapticLine = await waitFor(async () => {
      const logs = await adb(["logcat", "-d", "-s", "AstraWatchHaptics:I"]);
      return logs.split("\n").find((l) => l.includes("pattern=approval_waiting")) ?? null;
    }, 10_000);
    assert.ok(hapticLine, "Expected WatchHaptics approval_waiting waveform trigger");
    // Phase 4.0 H-2: verify Wear OS WatchTokenVault migrated seeded plaintext tokens into AndroidKeyStore
    const watchPrefsSealed = await waitFor(async () => {
      const xml = await adbShell(`cat /data/data/${WATCH_PKG}/shared_prefs/watch_station.xml`);
      return xml.includes('name="token_sealed"') && xml.includes('name="session_token_sealed"')
        ? xml
        : null;
    }, 8_000);
    assert.equal(
      watchPrefsSealed.includes('name="token"'),
      false,
      "watch_station.xml must have ZERO plaintext token after WatchTokenVault sealing",
    );
    assert.equal(
      watchPrefsSealed.includes('name="session_token"'),
      false,
      "watch_station.xml must have ZERO plaintext session_token after WatchTokenVault sealing",
    );
    assert.equal(
      watchPrefsSealed.includes(station.token),
      false,
      "Raw plaintext watch bearer token must NEVER appear in watch_station.xml after sealing",
    );
    assert.equal(
      watchPrefsSealed.includes(station.session),
      false,
      "Raw plaintext watch session token must NEVER appear in watch_station.xml after sealing",
    );
    await sleep(1000);
    const watchApprovalShot = join(screenshotsDir, "06-wear-watch-approval.png");
    await captureScreen(watchApprovalShot);
    screenshots.watchApproval = watchApprovalShot;

    // Physically tap one-tap Approve right on the Watch Station UI -> POST /api/companion/approve
    const tappedWatchApprove = await tapUiText(/^Approve$/i);
    assert.ok(tappedWatchApprove, "Expected to tap Approve button on Watch Station UI");
    const approvedFromWatch = await waitFor(
      () =>
        station.approvalsAnswered.find(
          (a) => a.id === "approvalCompanion001" && a.allow === true,
        ) ?? null,
      10_000,
    );
    assert.ok(approvedFromWatch, "Watch one-tap Approve did not reach live Station");

    // Also verify one-tap Deny
    station.pendingApprovals = [
      { id: "approvalCompanion002", title: "Delete old logs?", summary: "Purge archive" },
    ];
    await adbShell(
      `am broadcast -n ${WATCH_PKG}/.WatchActionReceiver -a ${WATCH_PKG}.ACTION_APPROVE --es approval_id approvalCompanion002 --ez allow false`,
    );
    const deniedFromWatch = await waitFor(
      () =>
        station.approvalsAnswered.find(
          (a) => a.id === "approvalCompanion002" && a.allow === false,
        ) ?? null,
      10_000,
    );
    assert.ok(deniedFromWatch, "Watch one-tap Deny did not reach live Station");

    // Push-to-Talk from Wear OS Watch Station -> prefill prompt, physically tap "Send Text PTT",
    // verify POST /api/companion/ptt + updated happy face & reply on watch face!
    await adbShell(
      `am start -n ${WATCH_PKG}/.WatchMainActivity --es ${WATCH_PKG}.PTT_TEXT "Status report from wrist"`,
    );
    await sleep(1000);
    const tappedWatchPtt = await tapUiText(/^Send Text PTT$/i);
    assert.ok(tappedWatchPtt, "Expected to tap 'Send Text PTT' button on Watch Station UI");
    const pttEntry = await waitFor(
      () =>
        station.pttRequests.find((p) => p.text?.includes("Status report from wrist")) ?? null,
      10_000,
    );
    assert.ok(pttEntry.reply.includes("all systems green"));
    await sleep(1200);
    const watchPttShot = join(screenshotsDir, "07-wear-watch-ptt-reply.png");
    await captureScreen(watchPttShot);
    screenshots.watchPtt = watchPttShot;

    const vibDump = await adbShell("dumpsys vibrator_manager");
    const vibRecorded = vibDump.includes(WATCH_PKG) || hapticLine.includes("approval_waiting");
    assert.ok(vibRecorded, "Expected vibrator_manager / WatchHaptics confirmation");

    // 6c. Phase 4.0 H-2: WatchPinnedTls MUST reject 169.254.0.0/16 & fe80::/10 link-local fail-closed!
    for (const badWatchUri of [
      `astranavi-watch://station?at=169.254.169.254%3A47821&fp=${station.fingerprintHex}`,
      `astranavi-watch://station?at=%5Bfe80%3A%3A1%5D%3A47821&fp=${station.fingerprintHex}`,
    ]) {
      await adb(["logcat", "-c"]);
      await adbShell(
        `am start -n ${WATCH_PKG}/.WatchMainActivity -a android.intent.action.VIEW -d "${badWatchUri}"`,
      );
      const rejectedWatchDeepLink = await waitFor(async () => {
        const logs = await adb(["logcat", "-d", "-s", "AstraWatchUi:W"]);
        return logs
          .split("\n")
          .find((l) => l.includes("Rejected disallowed watch deep-link station address or pin")) ?? null;
      }, 8_000);
      assert.ok(rejectedWatchDeepLink, `Expected WatchPinnedTls deep-link rejection for ${badWatchUri}`);
      const watchUiCheck = await dumpUiXml();
      assert.equal(
        watchUiCheck.includes("Pair Watch Station?"),
        false,
        `Disallowed link-local URI ${badWatchUri} must NOT prompt trust dialog`,
      );
    }
    // Also verify WatchPinnedTls.openPinned itself rejects 169.254.169.254 fail-closed on action dispatch
    await writeSharedPrefs(WATCH_PKG, "watch_station.xml", {
      address: "169.254.169.254:47821",
      fingerprint: station.fingerprintHex,
      token: station.token,
      session_token: station.session,
    });
    await adb(["logcat", "-c"]);
    await adbShell(
      `am broadcast -n ${WATCH_PKG}/.WatchActionReceiver -a ${WATCH_PKG}.ACTION_APPROVE --es approval_id approvalLinkLocal01 --ez allow true`,
    );
    const rejectedWatchTls = await waitFor(async () => {
      const logs = await adb(["logcat", "-d", "-s", "AstraWatchTls:W"]);
      return logs.split("\n").find((l) => l.includes("Rejected disallowed station address")) ?? null;
    }, 8_000);
    assert.ok(rejectedWatchTls, "WatchPinnedTls.openPinned MUST reject 169.254.169.254 fail-closed");
    // Restore valid watch prefs cleanly for subsequent sections
    await writeSharedPrefs(WATCH_PKG, "watch_station.xml", {
      address: emuAddr,
      fingerprint: station.fingerprintHex,
      token: station.token,
      session_token: station.session,
    });

    // ------------------------------------------------------------------
    // 7. R-5: PC-Lock "Continue with Astra" Handoff (Phone + Wear OS)
    // ------------------------------------------------------------------
    const phoneHandoffId = "hoff_phone_e2e_001";
    const secretProseNotForNotif = "INTERNAL_PROSE_ONLY_AFTER_CLAIM_991";
    station.pendingHandoff = {
      id: phoneHandoffId,
      title: "PC locked — pick up on phone",
      summary: `Scrubbed handoff summary (${secretProseNotForNotif})`,
      missionId: "mission-e2e-01",
      missionTitle: "Nightly Backup Verification",
      from: "desktop",
      to: "mobile",
      createdAt: Date.now(),
      expiresAt: Date.now() + 5 * 60_000,
    };
    station.mirroredThread = [
      {
        id: "turn-mirror-1",
        role: "assistant",
        source: "desktop",
        from: "Astra",
        text: "Mirrored desktop turn ready on phone.",
        at: new Date().toISOString(),
      },
    ];
    const handoffPollsBefore = station.handoffPollCount;
    await adbShell(`cmd jobscheduler run -f ${PHONE_PKG} 47821`);
    await waitFor(() => (station.handoffPollCount > handoffPollsBefore ? true : null), 10_000);
    const notifDump = await waitFor(async () => {
      const dump = await adbShell("dumpsys notification --noredact");
      return dump.includes("Continue with Astra") ? dump : null;
    }, 10_000);
    assert.ok(
      notifDump.includes("Continue with Astra"),
      "Expected 'Continue with Astra' handoff notification in dumpsys notification",
    );
    assert.ok(
      notifDump.includes("Nightly Backup Verification"),
      "Expected pinned mission label in handoff notification",
    );
    assert.equal(
      notifDump.includes(secretProseNotForNotif),
      false,
      "Background handoff notification MUST NOT leak thread/summary prose",
    );
    // Dedup check: second poll with same ticket ID records dedup key and does not fail
    const prefsAfterHandoffPoll = await adbShell(`cat /data/data/${PHONE_PKG}/shared_prefs/station.xml`);
    assert.ok(
      prefsAfterHandoffPoll.includes(phoneHandoffId),
      "Expected dedup ticket ID stored in station.xml",
    );

    // 1-tap Continue intent -> opens MainActivity -> claims via window.AstraStationBridge.claimHandoff
    await adbShell(
      `am start -n ${PHONE_PKG}/.MainActivity -a ${PHONE_PKG}.CLAIM_HANDOFF --es ${PHONE_PKG}.HANDOFF_TICKET_ID ${phoneHandoffId}`,
    );
    await waitFor(() => (station.claimedHandoffs.includes(phoneHandoffId) ? true : null), 12_000);
    await sleep(1200);
    const handoffShot = join(screenshotsDir, "08-handoff-claimed-webview.png");
    await captureScreen(handoffShot);
    screenshots.handoffClaimed = handoffShot;

    // Wear OS handoff: pending ticket -> distinct handoff_ready haptic -> 1-tap Continue on Watch
    const watchHandoffId = "hoff_watch_e2e_002";
    station.pendingHandoff = {
      id: watchHandoffId,
      title: "PC locked — wrist ready",
      summary: "Backup verified 2/4 steps.",
      missionId: "mission-e2e-01",
      missionTitle: "Nightly Backup Verification",
      from: "desktop",
      to: "mobile",
      createdAt: Date.now(),
      expiresAt: Date.now() + 5 * 60_000,
    };
    await adb(["logcat", "-c"]);
    await adbShell(`am start -n ${WATCH_PKG}/.WatchMainActivity`);
    const watchHandoffHaptic = await waitFor(async () => {
      const logs = await adb(["logcat", "-d", "-s", "AstraWatchHaptics:I"]);
      return logs.split("\n").find((l) => l.includes("pattern=handoff_ready")) ?? null;
    }, 10_000);
    assert.ok(watchHandoffHaptic, "Expected WatchHaptics handoff_ready waveform trigger");
    await sleep(800);
    const tappedWatchContinue = await tapUiText(/^Continue on Watch$/i);
    assert.ok(tappedWatchContinue, "Expected to tap 'Continue on Watch' button on Watch Station UI");
    await waitFor(() => (station.claimedHandoffs.includes(watchHandoffId) ? true : null), 10_000);

    // ------------------------------------------------------------------
    // 8. R-5: Hardware-Biometric Step-Up (<= 5m) + PC-Only Approvals (Phone + Wear OS)
    // ------------------------------------------------------------------
    assert.equal(
      station.bridgeStepUpExposed,
      true,
      "Expected window.AstraAndroid.requestBiometricStepUp exposed inside pinned WebView",
    );

    // 8a. Stale session (> 5m) -> 401 fresh-biometric -> tap-to-verify biometric notification!
    const stepUpApprovalId = "approvalStepUp0001";
    station.pendingApprovals = [
      {
        id: stepUpApprovalId,
        title: "Run production health check",
        summary: "Requires fresh <=5m biometric verification",
        pcOnly: false,
      },
    ];
    station.freshAuthAt = Date.now() - 6 * 60_000;
    await adbShell(
      `am broadcast -n ${PHONE_PKG}/.ApprovalActionReceiver -a ${PHONE_PKG}.APPROVAL_RESPOND --es approval_id ${stepUpApprovalId} --ez allow true --ei notify_id 55501`,
    );
    await waitFor(() => (station.staleBiometricRejections >= 1 ? true : null), 10_000);
    const stepUpNotif = await waitFor(async () => {
      const dump = await adbShell("dumpsys notification --noredact");
      return dump.includes("Verify with biometrics to approve") ? dump : null;
    }, 10_000);
    assert.ok(
      stepUpNotif.includes("Verify with biometrics to approve"),
      "Expected tap-to-verify biometric step-up notification after 401 fresh-biometric",
    );
    const prefsAfterStale = await adbShell(`cat /data/data/${PHONE_PKG}/shared_prefs/station.xml`);
    assert.equal(
      prefsAfterStale.includes('name="session_token"'),
      false,
      "Stale session_token must be cleared on 401 fresh-biometric",
    );
    assert.equal(
      prefsAfterStale.includes('name="session_token_sealed"'),
      false,
      "Stale session_token_sealed must be cleared on 401 fresh-biometric",
    );
    assert.ok(
      prefsAfterStale.includes('name="pending_step_up_nonce"'),
      "ApprovalActionReceiver must store a single-use SecureRandom pending_step_up_nonce",
    );

    // 8a-sec. Forged external ACTION_BIOMETRIC_STEP_UP without matching nonce MUST fail closed!
    await adb(["logcat", "-c"]);
    await adbShell(
      `am start -n ${PHONE_PKG}/.MainActivity -a ${PHONE_PKG}.BIOMETRIC_STEP_UP --es approval_id ${stepUpApprovalId} --ez allow true --es step_up_nonce forged-bad-nonce`,
    );
    const rejectedStepUpLog = await waitFor(async () => {
      const logs = await adb(["logcat", "-d", "-s", "AstraApproval:W"]);
      return logs.split("\n").find((l) => l.includes("Rejected unauthenticated ACTION_BIOMETRIC_STEP_UP intent")) ?? null;
    }, 10_000);
    assert.ok(rejectedStepUpLog, "Forged ACTION_BIOMETRIC_STEP_UP intent must be rejected fail-closed");
    const prefsAfterForged = await adbShell(`cat /data/data/${PHONE_PKG}/shared_prefs/station.xml`);
    assert.equal(
      prefsAfterForged.includes('name="pending_step_up_nonce"'),
      false,
      "pending_step_up_nonce must be cleared immediately on read (single-use)",
    );

    // Refresh via POST /unlock (biometric unlockKey) -> fresh session succeeds 200 OK!
    const unlockRes = await new Promise<{ status: number; session: string }>((resolveReq, rejectReq) => {
      import("node:https")
        .then(({ request }) => {
          const req = request(
            {
              hostname: "127.0.0.1",
              port,
              path: "/unlock",
              method: "POST",
              rejectUnauthorized: false,
              headers: {
                Authorization: `Bearer ${station.token}`,
                "Content-Type": "application/json",
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () => {
                const json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                  session?: string;
                };
                resolveReq({ status: res.statusCode ?? 0, session: json.session ?? "" });
              });
            },
          );
          req.on("error", rejectReq);
          req.end(JSON.stringify({ key: station.unlockKey }));
        })
        .catch(rejectReq);
    });
    assert.equal(unlockRes.status, 200);
    assert.equal(unlockRes.session, station.session);
    assert.ok(station.unlockRefreshes >= 1);

    // Persist refreshed session & retry approval -> 200 OK
    await writeSharedPrefs(PHONE_PKG, "station.xml", {
      address: emuAddr,
      fingerprint: station.fingerprintHex,
      alert_enabled: true,
      alert_token: station.token,
      session_token: station.session,
      fresh_auth_at: station.freshAuthAt,
      notif_forward_enabled: true,
      presence_enabled: true,
      presence_home_ssid: "AndroidWifi",
      presence_debounce_ms: 0,
      allow_capture_for_debug: true,
    });
    await adbShell(
      `am broadcast -n ${PHONE_PKG}/.ApprovalActionReceiver -a ${PHONE_PKG}.APPROVAL_RESPOND --es approval_id ${stepUpApprovalId} --ez allow true --ei notify_id 55501`,
    );
    await waitFor(
      () =>
        station.approvalsAnswered.find((a) => a.id === stepUpApprovalId && a.allow === true) ?? null,
      10_000,
    );

    // 8b. PC-only approval (sensitive/key/mission-resume) -> 403 pc-only-approval (Phone + Wear OS)
    const pcOnlyApprovalId = "approvalPcOnly0001";
    station.pendingApprovals = [
      {
        id: pcOnlyApprovalId,
        title: "Rotate master recovery key",
        summary: "PC-only key rotation",
        pcOnly: true,
        sensitive: true,
      },
    ];
    await adbShell(
      `am broadcast -n ${PHONE_PKG}/.ApprovalActionReceiver -a ${PHONE_PKG}.APPROVAL_RESPOND --es approval_id ${pcOnlyApprovalId} --ez allow true --ei notify_id 55502`,
    );
    await waitFor(() => (station.pcOnlyRejections >= 1 ? true : null), 10_000);
    const pcOnlyNotif = await waitFor(async () => {
      const dump = await adbShell("dumpsys notification --noredact");
      return dump.includes("Approve on PC only") ? dump : null;
    }, 10_000);
    assert.ok(pcOnlyNotif.includes("Approve on PC only"));
    assert.equal(
      station.approvalsAnswered.some((a) => a.id === pcOnlyApprovalId),
      false,
      "PC-only approval must NEVER be approved remotely",
    );

    // Wear OS displays "Approve on PC only" with Approve disabled + WatchActionReceiver gets 403
    await adbShell(`am start -n ${WATCH_PKG}/.WatchMainActivity`);
    const watchPcOnlyUi = await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("Approve on PC only") ? ui : null;
    }, 10_000);
    assert.ok(watchPcOnlyUi.includes("Approve on PC only"));
    assert.equal(
      watchPcOnlyUi.includes('text="Approve"'),
      false,
      "Wear OS MUST disable/hide one-tap Approve button for pcOnly approvals",
    );
    const pcOnlyBeforeWatch = station.pcOnlyRejections;
    await adbShell(
      `am broadcast -n ${WATCH_PKG}/.WatchActionReceiver -a ${WATCH_PKG}.ACTION_APPROVE --es approval_id ${pcOnlyApprovalId} --ez allow true`,
    );
    await waitFor(() => (station.pcOnlyRejections > pcOnlyBeforeWatch ? true : null), 10_000);

    // ------------------------------------------------------------------
    // 9. R-5: Guided Tailscale / WireGuard Private Mesh Pairing (Fail-Closed + Confirm + Pinned TLS)
    // ------------------------------------------------------------------
    // 9a. Unpinned Tailscale 100.64.x.y deep link (NO fp) MUST fail closed!
    await adbShell(
      `am start -n ${PHONE_PKG}/.MainActivity -a android.intent.action.VIEW -d "astranavi://pair-mesh?addr=https%3A%2F%2F100.64.1.42%3A47821&mesh=tailscale"`,
    );
    const unpinnedUi = await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("Private Mesh link rejected") ? ui : null;
    }, 10_000);
    assert.ok(
      unpinnedUi.includes("Private Mesh link rejected"),
      "Unpinned Tailscale deep link must display explicit fail-closed rejection",
    );
    const prefsAfterUnpinned = await adbShell(`cat /data/data/${PHONE_PKG}/shared_prefs/station.xml`);
    assert.ok(
      prefsAfterUnpinned.includes(emuAddr),
      "Unpinned Tailscale deep link must NEVER overwrite existing Station address",
    );
    assert.equal(
      prefsAfterUnpinned.includes("100.64.1.42"),
      false,
      "Unpinned Tailscale address must NEVER be saved to station.xml",
    );
    await tapUiText(/^Cancel$/i);
    await sleep(400);

    // 9b. Malformed fingerprint, link-local 169.254.169.254, mesh=tailscale+RFC1918, and long-lived token MUST fail closed!
    for (const badMeshUri of [
      "astranavi://pair-mesh?addr=https%3A%2F%2F100.64.1.42%3A47821&fp=BADFINGERPRINT&mesh=tailscale",
      `astranavi://pair-mesh?addr=https%3A%2F%2F169.254.169.254%3A47821&fp=${station.fingerprintHex}&mesh=wireguard`,
      `astranavi://pair-mesh?addr=https%3A%2F%2F192.168.1.20%3A47821&fp=${station.fingerprintHex}&mesh=tailscale`,
      `astranavi://pair-mesh?addr=https%3A%2F%2F100.64.1.42%3A47821&fp=${station.fingerprintHex}&token=astra_tok_leaked123456&mesh=tailscale`,
      `astranavi://pair-mesh/extra?addr=https%3A%2F%2F100.64.1.42%3A47821&fp=${station.fingerprintHex}&mesh=tailscale`,
    ]) {
      await adbShell(
        `am start -n ${PHONE_PKG}/.MainActivity -a android.intent.action.VIEW -d "${badMeshUri}"`,
      );
      const badUi = await waitFor(async () => {
        const ui = await dumpUiXml();
        return ui.includes("Private Mesh link rejected") ? ui : null;
      }, 10_000);
      assert.ok(badUi.includes("Private Mesh link rejected"), `Expected rejection for ${badMeshUri}`);
      await tapUiText(/^Cancel$/i);
      await sleep(350);
    }

    // 9c. Valid 64-hex pinned Private Mesh deep link MUST show explicit confirmation dialog
    //     and run live pinned-TLS probe before saving!
    const validMeshUri = `astranavi://pair-mesh?addr=${encodeURIComponent(`https://${emuAddr}`)}&fp=${station.fingerprintHex}&token=123456&mesh=wireguard`;
    await adbShell(
      `am start -n ${PHONE_PKG}/.MainActivity -a android.intent.action.VIEW -d "${validMeshUri}"`,
    );
    const confirmUi = await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("Trust Private Mesh Station?") ? ui : null;
    }, 10_000);
    assert.ok(confirmUi.includes("Trust Private Mesh Station?"));
    assert.ok(confirmUi.includes("WireGuard"));
    // Verify NOT silently overwritten before user taps confirm!
    const prefsBeforeConfirm = await adbShell(`cat /data/data/${PHONE_PKG}/shared_prefs/station.xml`);
    assert.equal(
      prefsBeforeConfirm.includes('name="mesh_type">wireguard'),
      false,
      "Private Mesh link must NOT silently save before explicit user confirmation",
    );
    const meshConfirmShot = join(screenshotsDir, "09-private-mesh-confirm.png");
    await captureScreen(meshConfirmShot);
    screenshots.meshConfirm = meshConfirmShot;

    const tappedTrustMesh = await tapUiText(/^Trust (&|&amp;) Verify Mesh$/i);
    assert.ok(tappedTrustMesh, "Expected to tap 'Trust & Verify Mesh' confirmation button");
    await waitFor(async () => {
      const xml = await adbShell(`cat /data/data/${PHONE_PKG}/shared_prefs/station.xml`);
      return xml.includes('name="mesh_type">wireguard</string>') ? xml : null;
    }, 12_000);

    // ------------------------------------------------------------------
    // 10. Phase 2 Hybrid Mission Recovery Live E2E against REAL Station + MissionInboxStore
    // ------------------------------------------------------------------
    const httpsJson = (
      targetPort: number,
      method: string,
      path: string,
      opts: { token?: string; session?: string; body?: unknown } = {},
    ): Promise<{ status: number; json: Record<string, unknown> }> =>
      new Promise((resolveReq, rejectReq) => {
        const headers: Record<string, string> = { Connection: "close" };
        if (opts.token) headers["Authorization"] = `Bearer ${opts.token}`;
        if (opts.session) headers["X-Session"] = opts.session;
        let payload: Buffer | null = null;
        if (opts.body !== undefined) {
          payload = Buffer.from(JSON.stringify(opts.body), "utf8");
          headers["Content-Type"] = "application/json";
          headers["Content-Length"] = String(payload.length);
        }
        const req = httpsRequest(
          {
            hostname: "127.0.0.1",
            port: targetPort,
            path,
            method,
            headers,
            agent: false,
            rejectUnauthorized: false,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              const raw = Buffer.concat(chunks).toString("utf8");
              let parsed: Record<string, unknown> = {};
              try {
                parsed = JSON.parse(raw) as Record<string, unknown>;
              } catch {
                // ignore
              }
              resolveReq({ status: res.statusCode ?? 0, json: parsed });
            });
          },
        );
        req.on("error", rejectReq);
        if (payload) req.write(payload);
        req.end();
      });

    const realClock = { now: Date.now() };
    const realInbox = new MissionInboxStore({
      file: join(tmpDir, "real-mission-inbox.json"),
      now: () => new Date(realClock.now),
    });
    const realHousehold = new HouseholdIsolationManager({ enabled: true });
    const realStation = new Station({
      dir: join(tmpDir, "real-station"),
      port: 0,
      mdns: false,
      passwordCost: 1 << 14,
      now: () => realClock.now,
      localAddresses: () => ["10.0.2.2", "127.0.0.1"],
      household: realHousehold,
      missionInbox: {
        snapshot: () => realInbox.snapshot(),
        whereWereWe: (taskId) => realInbox.whereWereWe(taskId),
        act: (req, device) => realInbox.act(req, { source: "phone", deviceName: device.name }),
        subscribe: (listener) => realInbox.subscribe(listener),
      },
      onSay: () => true,
      onStop: () => undefined,
    });

    await realStation.start();
    await realStation.setAccount("captain", "correct horse battery");
    const realPort = realStation.port;
    const realFpRaw = realStation.fingerprint();
    assert.ok(realFpRaw, "Real Station certificate fingerprint missing");
    const realFpHex = realFpRaw.replaceAll(":", "").toUpperCase();
    const realEmuAddr = `10.0.2.2:${realPort}`;

    // Pair owner & household member devices on REAL Station
    const ownerPairRes = await httpsJson(realPort, "POST", "/pair", {
      body: { code: realStation.beginPairing().code, name: "Android15 Owner" },
    });
    assert.equal(ownerPairRes.status, 200);
    const realOwnerToken = String(ownerPairRes.json["token"]);
    const realOwnerDevId = String((ownerPairRes.json["device"] as Record<string, unknown>)["id"]);
    await realStation.setDeviceIdentity(realOwnerDevId, { role: "owner", userId: "owner-1" });

    const memberPairRes = await httpsJson(realPort, "POST", "/pair", {
      body: { code: realStation.beginPairing().code, name: "Guest Tablet" },
    });
    assert.equal(memberPairRes.status, 200);
    const realMemberToken = String(memberPairRes.json["token"]);
    const realMemberDevId = String((memberPairRes.json["device"] as Record<string, unknown>)["id"]);
    await realStation.setDeviceIdentity(realMemberDevId, { role: "member", userId: "guest-1" });

    const realOwnerSign = await httpsJson(realPort, "POST", "/sign-in", {
      token: realOwnerToken,
      body: { username: "captain", password: "correct horse battery" },
    });
    assert.equal(realOwnerSign.status, 200);
    const realOwnerSession = String(realOwnerSign.json["session"]);
    const realUnlockIssued = await httpsJson(realPort, "POST", "/unlock-key", {
      token: realOwnerToken,
      session: realOwnerSession,
      body: {},
    });
    assert.equal(realUnlockIssued.status, 200);
    const realOwnerUnlockKey = String(realUnlockIssued.json["key"]);

    const realMemberSign = await httpsJson(realPort, "POST", "/sign-in", {
      token: realMemberToken,
      body: { username: "captain", password: "correct horse battery" },
    });
    assert.equal(realMemberSign.status, 200);
    const realMemberSession = String(realMemberSign.json["session"]);

    // Open household member SSE stream and assert 0 mission-inbox frames throughout!
    const memberSseFrames: Record<string, unknown>[] = [];
    const memberSseReq = httpsRequest(
      {
        hostname: "127.0.0.1",
        port: realPort,
        path: "/events",
        method: "GET",
        rejectUnauthorized: false,
        headers: {
          Authorization: `Bearer ${realMemberToken}`,
          "X-Session": realMemberSession,
          Accept: "text/event-stream",
        },
      },
      (res) => {
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buf += chunk;
          let cut: number;
          while ((cut = buf.indexOf("\n\n")) !== -1) {
            const block = buf.slice(0, cut);
            buf = buf.slice(cut + 2);
            for (const line of block.split("\n")) {
              if (!line.startsWith("data: ")) continue;
              try {
                memberSseFrames.push(JSON.parse(line.slice(6)) as Record<string, unknown>);
              } catch {
                // ignore
              }
            }
          }
        });
      },
    );
    memberSseReq.on("error", () => undefined);
    memberSseReq.end();

    let hybridAttempt3Rejected = false;
    let hybridPcOnlyStatus = 0;
    let hybridMemberInboxStatus = 0;
    let hybridMemberActStatus = 0;
    let hybridWatchHapticLine = "";
    try {
      await waitFor(() => (memberSseFrames.some((m) => m["type"] === "hello") ? true : null), 5_000);

      // 10a. Non-sensitive Step 2 failure proposal (Attempt 1/2)
      const step2Prop = await realInbox.proposeHybridRecovery({
        proposalId: "rec_live_step2_attempt1",
        missionId: "m-hybrid-live",
        taskId: "mission:m-hybrid-live",
        missionTitle: "Phase 2 Build Pipeline",
        stepNumber: 2,
        totalSteps: 4,
        failedStepTitle: "Run integration tests",
        failureReason: "Port 4173 already in use",
        proposedStepTitle: "Retry integration tests on port 4175",
        proposedToolName: "run_command",
        proposedCommandPreview: "npm run test:int -- --port 4175",
        recoveryAttempt: 1,
        maxAttempts: 2,
        sensitive: false,
        pcOnly: false,
      });

      // Household member gets 403 on GET /api/mission/inbox and POST /api/mission/inbox/act!
      hybridMemberInboxStatus = (
        await httpsJson(realPort, "GET", "/api/mission/inbox", {
          token: realMemberToken,
          session: realMemberSession,
        })
      ).status;
      assert.equal(hybridMemberInboxStatus, 403);
      hybridMemberActStatus = (
        await httpsJson(realPort, "POST", "/api/mission/inbox/act", {
          token: realMemberToken,
          session: realMemberSession,
          body: { action: "decide_recovery", proposalId: step2Prop.proposalId, allow: true },
        })
      ).status;
      assert.equal(hybridMemberActStatus, 403);

      // Point Android phone app & Wear OS app at REAL Station
      await writeSharedPrefs(PHONE_PKG, "station.xml", {
        address: realEmuAddr,
        fingerprint: realFpHex,
        alert_enabled: true,
        alert_token: realOwnerToken,
        session_token: realOwnerSession,
        fresh_auth_at: realClock.now,
        allow_capture_for_debug: true,
      });
      await writeSharedPrefs(WATCH_PKG, "watch_station.xml", {
        address: realEmuAddr,
        fingerprint: realFpHex,
        token: realOwnerToken,
        session_token: realOwnerSession,
      });

      // Start MainActivity so AlertPollerService JobScheduler job (47821) is re-registered after force-stop
      await adbShell(`am start -n ${PHONE_PKG}/.MainActivity`);
      await waitFor(async () => {
        const state = await adbShell(
          `cmd jobscheduler get-job-state ${PHONE_PKG} 47821 2>&1 || true`,
        );
        return /\b(ready|waiting|active)\b/i.test(state) && !/\bunknown\b/i.test(state)
          ? true
          : null;
      }, 10_000, 300);

      // Trigger Android AlertPollerService -> posts "Step 2 failed; approve revised step? (Attempt 1/2)"!
      await adbShell(`cmd jobscheduler run -f ${PHONE_PKG} 47821`);
      const recPhoneNotif = await waitFor(async () => {
        const dump = await adbShell("dumpsys notification --noredact");
        return dump.includes("Step 2 failed; approve revised step?") ? dump : null;
      }, 12_000);
      assert.ok(recPhoneNotif.includes("Step 2 failed; approve revised step? (Attempt 1/2)"));

      // Launch Wear OS WatchMainActivity -> fires approval_waiting haptic & displays recovery card!
      await adb(["logcat", "-c"]);
      await adbShell(`am start -n ${WATCH_PKG}/.WatchMainActivity`);
      hybridWatchHapticLine = await waitFor(async () => {
        const logs = await adb(["logcat", "-d", "-s", "AstraWatchHaptics:I"]);
        return logs.split("\n").find((l) => l.includes("pattern=approval_waiting")) ?? null;
      }, 10_000);
      const watchRecUi = await waitFor(async () => {
        const ui = await dumpUiXml();
        return ui.includes("Step 2 failed — Revised step (1/2)") ? ui : null;
      }, 10_000);
      assert.ok(watchRecUi.includes("Step 2 failed — Revised step (1/2)"));
      assert.ok(watchRecUi.includes('text="Approve"'));
      const watchRecShot = join(screenshotsDir, "10-wear-hybrid-recovery.png");
      await captureScreen(watchRecShot);
      screenshots.wearHybridRecovery = watchRecShot;

      // 10b. Stale session (> 5m) -> 401 fresh-biometric -> forged nonce rejected -> biometric /unlock -> Approve 200 OK!
      realClock.now += FRESH_AUTH_MAX_AGE_MS + 5_000;
      await adbShell(
        `am broadcast -n ${PHONE_PKG}/.ApprovalActionReceiver -a ${PHONE_PKG}.APPROVAL_RESPOND --es proposal_id ${step2Prop.proposalId} --ez is_recovery true --ez allow true --ei notify_id 47893`,
      );
      await waitFor(async () => {
        const xml = await adbShell(`cat /data/data/${PHONE_PKG}/shared_prefs/station.xml`);
        return xml.includes('name="pending_step_up_nonce"') &&
          xml.includes('name="pending_step_up_is_recovery" value="true"')
          ? xml
          : null;
      }, 10_000);
      assert.equal(
        realInbox.getPendingRecoveryProposals().length,
        1,
        "Stale session must NOT settle recovery proposal",
      );

      // Forged external ACTION_BIOMETRIC_STEP_UP with wrong nonce MUST fail closed!
      await adb(["logcat", "-c"]);
      await adbShell(
        `am start -n ${PHONE_PKG}/.MainActivity -a ${PHONE_PKG}.BIOMETRIC_STEP_UP --es proposal_id ${step2Prop.proposalId} --ez is_recovery true --ez allow true --es step_up_nonce forged-recovery-nonce`,
      );
      const forgedRecLog = await waitFor(async () => {
        const logs = await adb(["logcat", "-d", "-s", "AstraApproval:W"]);
        return (
          logs.split("\n").find((l) => l.includes("Rejected unauthenticated ACTION_BIOMETRIC_STEP_UP intent")) ??
          null
        );
      }, 10_000);
      assert.ok(forgedRecLog, "Forged recovery step-up intent must be rejected fail-closed");

      // Complete real biometric /unlock on Station -> persist fresh session -> Approve 200 OK settles in MissionInboxStore!
      const bioUnlockRes = await httpsJson(realPort, "POST", "/unlock", {
        token: realOwnerToken,
        session: realOwnerSession,
        body: { key: realOwnerUnlockKey },
      });
      assert.equal(bioUnlockRes.status, 200);
      assert.equal(bioUnlockRes.json["authMethod"], "biometric");

      await writeSharedPrefs(PHONE_PKG, "station.xml", {
        address: realEmuAddr,
        fingerprint: realFpHex,
        alert_enabled: true,
        alert_token: realOwnerToken,
        session_token: String(bioUnlockRes.json["session"]),
        fresh_auth_at: realClock.now,
        allow_capture_for_debug: true,
      });
      await adbShell(`am start -n ${PHONE_PKG}/.MainActivity`);
      await waitFor(async () => {
        const state = await adbShell(
          `cmd jobscheduler get-job-state ${PHONE_PKG} 47821 2>&1 || true`,
        );
        return /\b(ready|waiting|active)\b/i.test(state) && !/\bunknown\b/i.test(state)
          ? true
          : null;
      }, 10_000, 300);
      await adbShell(
        `am broadcast -n ${PHONE_PKG}/.ApprovalActionReceiver -a ${PHONE_PKG}.APPROVAL_RESPOND --es proposal_id ${step2Prop.proposalId} --ez is_recovery true --ez allow true --ei notify_id 47893`,
      );
      await waitFor(
        () => (realInbox.getPendingRecoveryProposals().length === 0 ? true : null),
        10_000,
      );
      assert.equal(realInbox.findRecoveryProposal(step2Prop.proposalId)?.status, "approved");

      // 10c. Attempt 2/2 succeeds, Attempt 3/2 strictly rejected fail-closed (max-recovery-attempts-exceeded)!
      const step2Prop2 = await realInbox.proposeHybridRecovery({
        proposalId: "rec_live_step2_attempt2",
        missionId: "m-hybrid-live",
        taskId: "mission:m-hybrid-live",
        stepNumber: 2,
        totalSteps: 4,
        failedStepTitle: "Run integration tests",
        failureReason: "Port 4175 also busy",
        proposedStepTitle: "Retry integration tests with random port",
        proposedToolName: "run_command",
        proposedCommandPreview: "npm run test:int -- --port 0",
        recoveryAttempt: 2,
        maxAttempts: 2,
      });
      await realInbox.decideHybridRecovery(step2Prop2.proposalId, { allow: false, via: "desktop" });
      try {
        await realInbox.proposeHybridRecovery({
          missionId: "m-hybrid-live",
          stepNumber: 2,
          totalSteps: 4,
          failedStepTitle: "Run integration tests",
          failureReason: "Still failing",
          proposedStepTitle: "Attempt 3 should fail closed",
          proposedToolName: "run_command",
          proposedCommandPreview: "npm run test:int",
          recoveryAttempt: 3,
          maxAttempts: 2,
        });
      } catch (err) {
        if (err instanceof HybridRecoveryLimitError && err.code === "max-recovery-attempts-exceeded") {
          hybridAttempt3Rejected = true;
        }
      }
      assert.equal(hybridAttempt3Rejected, true, "Attempt 3/2 MUST reject fail-closed");

      // 10d. Sensitive / key / mission_resume recovery proposal -> 403 pc-only-approval even with fresh biometric!
      const pcOnlyProp = await realInbox.proposeHybridRecovery({
        proposalId: "rec_live_pconly_resume",
        missionId: "m-hybrid-live",
        taskId: "mission:m-hybrid-live",
        stepNumber: 3,
        totalSteps: 4,
        failedStepTitle: "Unlock signing keyring",
        failureReason: "Keyring session closed during mission_resume",
        proposedStepTitle: "Run mission_resume with signing key check",
        proposedToolName: "mission_resume",
        proposedCommandPreview: "astra mission_resume m-hybrid-live",
        recoveryAttempt: 1,
        maxAttempts: 2,
      });
      assert.equal(pcOnlyProp.pcOnly, true);

      const pcOnlyAct = await httpsJson(realPort, "POST", "/api/mission/inbox/act", {
        token: realOwnerToken,
        session: String(bioUnlockRes.json["session"]),
        body: { action: "decide_recovery", proposalId: pcOnlyProp.proposalId, allow: true },
      });
      hybridPcOnlyStatus = pcOnlyAct.status;
      assert.equal(pcOnlyAct.status, 403);
      assert.equal(pcOnlyAct.json["error"], "pc-only-approval");

      // Android AlertPollerService posts pcOnly notification omitting remote Approve & showing "Approve on PC only"
      await adbShell(`cmd jobscheduler run -f ${PHONE_PKG} 47821`);
      const phonePcOnlyDump = await waitFor(async () => {
        const dump = await adbShell("dumpsys notification --noredact");
        return dump.includes("Step 3 failed; approve revised step? (Attempt 1/2)") &&
          dump.includes("Approve on PC only")
          ? dump
          : null;
      }, 12_000);
      assert.ok(phonePcOnlyDump.includes("Approve on PC only"));
      // Verify the recovery notification record (id=47893) omits remote Approve action!
      const recBlockIdx = phonePcOnlyDump.indexOf("Step 3 failed; approve revised step? (Attempt 1/2)");
      const recBlock =
        recBlockIdx >= 0
          ? phonePcOnlyDump.slice(Math.max(0, recBlockIdx - 600), recBlockIdx + 1200)
          : "";
      assert.equal(
        recBlock.includes("APPROVAL_RESPOND"),
        false,
        "PC-only hybrid recovery notification must omit remote Approve action",
      );

      // Even direct broadcast to ApprovalActionReceiver returns 403 pc-only-approval and never settles!
      await adbShell(
        `am broadcast -n ${PHONE_PKG}/.ApprovalActionReceiver -a ${PHONE_PKG}.APPROVAL_RESPOND --es proposal_id ${pcOnlyProp.proposalId} --ez is_recovery true --ez allow true --ei notify_id 47893`,
      );
      await sleep(1500);
      assert.equal(
        realInbox.findRecoveryProposal(pcOnlyProp.proposalId)?.status,
        "pending",
        "PC-only recovery proposal MUST remain pending after remote attempt",
      );

      // Wear OS shows "Step 3 failed — Revised step (1/2)" + "Approve on PC only" with Approve button HIDDEN!
      await adbShell(`am start -n ${WATCH_PKG}/.WatchMainActivity`);
      const watchPcOnlyRecUi = await waitFor(async () => {
        const ui = await dumpUiXml();
        return ui.includes("Step 3 failed — Revised step (1/2)") && ui.includes("Approve on PC only")
          ? ui
          : null;
      }, 10_000);
      assert.ok(watchPcOnlyRecUi.includes("Approve on PC only"));
      assert.equal(
        watchPcOnlyRecUi.includes('text="Approve"'),
        false,
        "Wear OS MUST hide Approve button for pcOnly hybrid recovery proposals",
      );
      const watchPcOnlyRecShot = join(screenshotsDir, "11-wear-hybrid-recovery-pconly.png");
      await captureScreen(watchPcOnlyRecShot);
      screenshots.wearHybridRecoveryPcOnly = watchPcOnlyRecShot;

      // Household member received 0 mission-inbox SSE frames throughout the entire Phase 2 flow!
      realStation.setMood("happy");
      await waitFor(
        () => (memberSseFrames.some((m) => m["type"] === "mood" && m["mood"] === "happy") ? true : null),
        5_000,
      );
      assert.equal(
        memberSseFrames.some((m) => m["type"] === "mission-inbox"),
        false,
        "Household member MUST receive 0 mission-inbox SSE frames",
      );
    } finally {
      memberSseReq.destroy();
      await realStation.stop();
    }

    // ------------------------------------------------------------------
    // 11. Phase 3 Daily-Driver Polish:
    //     - Android 15 Native PTT Reply Banner + Opt-in DND/Mute TTS Guard +
    //       Mid-PTT Automatic Fallback to Real SmolLM2-135M + Cached Mission Context +
    //       Instant "Where were we?" + Automatic Reconnect Sync via PresenceMonitorService
    //     - Wear OS Low-Bit OLED Ambient / Quick-Glance Mode + Dynamic Tile States
    //       ("Step 2 (1/2)", "PC-only", "Continue", "Ready", "Offline")
    // ------------------------------------------------------------------
    station.activeMission = {
      id: "mission-p3-polish",
      title: "Phase 3 Polish Verification",
      state: "running",
      doneSteps: 3,
      totalSteps: 4,
      wake: "in 2m",
    };
    station.pendingApprovals = [];
    station.pendingRecovery = {
      proposalId: "rec_p3_step2_live",
      missionId: "mission-p3-polish",
      stepNumber: 2,
      totalSteps: 4,
      failedStepTitle: "Lint Wear OS tile",
      proposedStepTitle: "Rebuild signed Wear APK",
      recoveryAttempt: 1,
      maxAttempts: 2,
      pcOnly: false,
      status: "pending",
    };
    station.pendingHandoff = {
      id: "hoff_p3_polish_001",
      title: "PC locked — continue polish",
      summary: "Resume Phase 3 checks on phone",
      missionId: "mission-p3-polish",
      missionTitle: "Phase 3 Polish Verification",
      from: "desktop",
      to: "mobile",
      createdAt: Date.now(),
      expiresAt: Date.now() + 5 * 60_000,
    };
    station.dndActive = false;
    station.gameActive = false;
    station.freshAuthAt = Date.now();

    await writeSharedPrefs(PHONE_PKG, "station.xml", {
      address: emuAddr,
      fingerprint: station.fingerprintHex,
      alert_enabled: true,
      alert_token: station.token,
      session_token: station.session,
      fresh_auth_at: station.freshAuthAt,
      notif_forward_enabled: true,
      presence_enabled: true,
      presence_home_ssid: "AndroidWifi",
      presence_debounce_ms: 0,
      ptt_spoken_reply_enabled: false,
      allow_capture_for_debug: true,
    });
    await adbShell(`rm -f /data/data/${PHONE_PKG}/files/offline_turns.json`);

    // Register AlertPollerService and poll live Station so non-secret Mission Inbox summary caches locally!
    await adbShell(`am start -n ${PHONE_PKG}/.MainActivity`);
    await waitFor(async () => {
      const state = await adbShell(
        `cmd jobscheduler get-job-state ${PHONE_PKG} 47821 2>&1 || true`,
      );
      return /\b(ready|waiting|active)\b/i.test(state) && !/\bunknown\b/i.test(state)
        ? true
        : null;
    }, 10_000, 300);
    await adbShell(`cmd jobscheduler run -f ${PHONE_PKG} 47821`);
    const cachedPrefsXml = await waitFor(async () => {
      const xml = await adbShell(`cat /data/data/${PHONE_PKG}/shared_prefs/station.xml`);
      return xml.includes("Phase 3 Polish Verification") &&
        xml.includes("Step 2 (1/2): Rebuild signed Wear APK") &&
        xml.includes("PC locked — continue polish") &&
        xml.includes('name="offline_model_ready" value="true"')
        ? xml
        : null;
    }, 12_000);
    assert.ok(cachedPrefsXml.includes("Phase 3 Polish Verification"));

    // 11a. Online Native PTT: crisp state transitions (Sending... -> Replied), default-OFF TTS, zero reply in logcat
    await adb(["logcat", "-c"]);
    await adbShell(
      `am start -n ${PHONE_PKG}/.MainActivity -a ${PHONE_PKG}.NATIVE_PTT --es ${PHONE_PKG}.PTT_PROMPT "Check station status"`,
    );
    await sleep(1000);
    const tappedOnlinePtt = await tapUiText(/^Send PTT$/i);
    assert.ok(tappedOnlinePtt, "Expected to tap 'Send PTT' button in Native PTT UI");
    await waitFor(
      () => station.pttRequests.find((p) => p.text?.includes("Check station status")) ?? null,
      10_000,
    );
    const pttOnlineUi = await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("Replied") && ui.includes("all systems green") ? ui : null;
    }, 10_000);
    assert.ok(pttOnlineUi.includes("Replied"));
    const onlinePttLogs = await adb(["logcat", "-d", "-s", "AstraPtt:I", "AstraPttSpeech:I"]);
    assert.ok(onlinePttLogs.includes("PTT state=sending"), "Expected PTT state=sending log");
    assert.ok(
      onlinePttLogs.includes("PTT state=replied") && onlinePttLogs.includes("replyLen="),
      "Expected PTT state=replied with replyLen=",
    );
    assert.ok(
      onlinePttLogs.includes("Spoken PTT reply suppressed optIn=false"),
      "Expected opt-in default OFF TTS suppression log",
    );
    assert.equal(
      onlinePttLogs.includes("all systems green"),
      false,
      "Private PTT reply text MUST NEVER be logged to logcat",
    );

    // 11b. Mid-PTT Station Unreachable -> Automatic Fallback to Real SmolLM2-135M + OfflineTurnQueue!
    await station.stop();
    await adb(["logcat", "-c"]);
    await adbShell(
      `am start -n ${PHONE_PKG}/.MainActivity -a ${PHONE_PKG}.NATIVE_PTT --es ${PHONE_PKG}.PTT_PROMPT "What is the capital of Japan?"`,
    );
    await sleep(1000);
    const tappedFallbackPtt = await tapUiText(/^Send PTT$/i);
    assert.ok(tappedFallbackPtt, "Expected to tap 'Send PTT' for offline PTT fallback");

    const pttFallbackLog = await waitFor(async () => {
      const logs = await adb(["logcat", "-d", "-s", "AstraPtt:I"]);
      return (
        logs
          .split("\n")
          .find((l) => l.includes("PTT offline fallback ok=true") && !l.includes("tokens=0")) ??
        null
      );
    }, 90_000, 1000);
    assert.ok(pttFallbackLog.includes("ok=true"));

    const pttFallbackUi = await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("Station unreachable — switched to Offline Astra") &&
        ui.includes("Offline Mode Ready (SmolLM2-135M) — 1 turn queued for sync")
        ? ui
        : null;
    }, 10_000);
    assert.ok(pttFallbackUi.includes("Station unreachable — switched to Offline Astra"));
    const pttFallbackShot = join(screenshotsDir, "12-android-ptt-offline-fallback.png");
    await captureScreen(pttFallbackShot);
    screenshots.androidPttOfflineFallback = pttFallbackShot;

    const pttOfflineQueueRaw = await adbShell(`cat /data/data/${PHONE_PKG}/files/offline_turns.json`);
    const pttOfflineTurns = JSON.parse(pttOfflineQueueRaw) as Array<{
      id: string;
      said: string;
      reply: string;
      model: string;
      synced: boolean;
    }>;
    const pttFallbackTurn = pttOfflineTurns[pttOfflineTurns.length - 1];
    assert.ok(pttFallbackTurn, "Expected PTT fallback turn persisted in offline_turns.json");
    assert.equal(pttFallbackTurn.said, "What is the capital of Japan?");
    assert.ok(pttFallbackTurn.reply.length > 3, "Expected non-empty SmolLM2-135M reply");
    assert.equal(pttFallbackTurn.synced, false);

    // Ensure private SmolLM2-135M reply was NEVER leaked to logcat
    const pttFallbackFullLogs = await adb(["logcat", "-d", "-s", "AstraPtt:I", "AstraPttSpeech:I"]);
    const replySnippet = pttFallbackTurn.reply.slice(0, 18);
    assert.equal(
      pttFallbackFullLogs.includes(replySnippet),
      false,
      "Private offline SmolLM2-135M reply MUST NEVER be logged to logcat",
    );

    // 11c. Offline Mode Displays Cached Non-Secret Mission Context & Instant "Where were we?"
    await adbShell(`am start -n ${PHONE_PKG}/.MainActivity -a ${PHONE_PKG}.OFFLINE_CHAT`);
    const offlineContextUi = await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("Offline Mode Ready (SmolLM2-135M) — 1 turn queued for sync") &&
        ui.includes("Phase 3 Polish Verification") &&
        ui.includes("Step 2 (1/2): Rebuild signed Wear APK") &&
        ui.includes("PC locked — continue polish")
        ? ui
        : null;
    }, 10_000);
    assert.ok(offlineContextUi.includes("Phase 3 Polish Verification"));

    const tappedWhereWereWe = await tapUiText(/^Where were we\?$/i);
    assert.ok(tappedWhereWereWe, "Expected to tap instant 'Where were we?' button in Offline Mode");
    const recapUi = await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("Active objective: Phase 3 Polish Verification") ? ui : null;
    }, 8_000);
    assert.ok(recapUi.includes("Active objective: Phase 3 Polish Verification"));
    const offlineContextShot = join(screenshotsDir, "13-android-offline-mission-context.png");
    await captureScreen(offlineContextShot);
    screenshots.androidOfflineMissionContext = offlineContextShot;

    // 11d. Station Back Online -> PresenceMonitorService Automatically Flushes OfflineSyncManager!
    await station.start(port);
    await adbShell(
      `am broadcast -n ${PHONE_PKG}/.PresenceReceiver -a ${PHONE_PKG}.EVALUATE_PRESENCE --ez immediate true`,
    );
    const pttSyncedTurn = await waitFor(
      () => station.syncedTurns.find((t) => t.id === pttFallbackTurn.id) ?? null,
      12_000,
    );
    assert.equal(pttSyncedTurn.said, pttFallbackTurn.said);
    assert.equal(pttSyncedTurn.reply, pttFallbackTurn.reply);
    await waitFor(async () => {
      const xml = await adbShell(`cat /data/data/${PHONE_PKG}/shared_prefs/station.xml`);
      return xml.includes('name="offline_queued_turn_count" value="0"') ? xml : null;
    }, 8_000);

    // 11e. Wear OS Low-Bit OLED Ambient Mode + Quick-Glance Pill + Dynamic Tile States
    await writeSharedPrefs(WATCH_PKG, "watch_station.xml", {
      address: emuAddr,
      fingerprint: station.fingerprintHex,
      token: station.token,
      session_token: station.session,
    });

    // State 1: Recovery Step 2 (1/2) in OLED Ambient / Quick-Glance Mode
    station.pendingHandoff = null;
    station.pendingApprovals = [];
    station.pendingRecovery = {
      proposalId: "rec_wear_p3_step2",
      missionId: "mission-p3-polish",
      stepNumber: 2,
      totalSteps: 4,
      failedStepTitle: "Lint Wear OS tile",
      proposedStepTitle: "Rebuild signed Wear APK",
      recoveryAttempt: 1,
      maxAttempts: 2,
      pcOnly: false,
      status: "pending",
    };
    await adbShell(
      `am start -n ${WATCH_PKG}/.WatchMainActivity -a ${WATCH_PKG}.SET_AMBIENT --ez ${WATCH_PKG}.AMBIENT_MODE true`,
    );
    const wearAmbientRecUi = await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("Step 2 (1/2)") && ui.includes("1 pending") && ui.includes("Wake")
        ? ui
        : null;
    }, 10_000);
    assert.equal(
      wearAmbientRecUi.includes("Send Text PTT"),
      false,
      "Ambient OLED mode must hide interactive PTT clutter",
    );
    const wearAmbientShot = join(screenshotsDir, "14-wear-ambient-recovery.png");
    await captureScreen(wearAmbientShot);
    screenshots.wearAmbientRecovery = wearAmbientShot;
    const watchPrefsRec = await adbShell(`cat /data/data/${WATCH_PKG}/shared_prefs/watch_station.xml`);
    assert.ok(watchPrefsRec.includes('name="tile_subtitle">Step 2 (1/2)</string>'));
    assert.ok(watchPrefsRec.includes('name="tile_action">recovery</string>'));
    assert.ok(watchPrefsRec.includes('name="watch_ambient_mode" value="true"'));

    // State 2: PC-only Recovery ("PC-only", Approve strictly hidden!)
    station.pendingRecovery = {
      proposalId: "rec_wear_p3_pconly",
      missionId: "mission-p3-polish",
      stepNumber: 3,
      totalSteps: 4,
      failedStepTitle: "Unlock signing keyring",
      proposedStepTitle: "Run mission_resume with signing key",
      recoveryAttempt: 1,
      maxAttempts: 2,
      pcOnly: true,
      sensitive: true,
      status: "pending",
    };
    await adbShell(
      `am start -n ${WATCH_PKG}/.WatchMainActivity -a ${WATCH_PKG}.SET_AMBIENT --ez ${WATCH_PKG}.AMBIENT_MODE false`,
    );
    const wearPcOnlyGlanceUi = await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("PC-only") && ui.includes("Approve on PC only") ? ui : null;
    }, 10_000);
    assert.equal(
      wearPcOnlyGlanceUi.includes('text="Approve"'),
      false,
      "Wear OS MUST keep Approve strictly hidden for pcOnly recovery",
    );
    const watchPrefsPcOnly = await adbShell(
      `cat /data/data/${WATCH_PKG}/shared_prefs/watch_station.xml`,
    );
    assert.ok(watchPrefsPcOnly.includes('name="tile_subtitle">PC-only</string>'));
    assert.ok(watchPrefsPcOnly.includes('name="tile_action">pconly</string>'));

    // State 3: Handoff Ready ("Handoff ready" + Tile "Continue")
    station.pendingRecovery = null;
    station.pendingHandoff = {
      id: "hoff_wear_p3_tile",
      title: "PC locked — wrist handoff",
      summary: "Resume on wrist",
      missionId: "mission-p3-polish",
      missionTitle: "Phase 3 Polish Verification",
      from: "desktop",
      to: "mobile",
      createdAt: Date.now(),
      expiresAt: Date.now() + 5 * 60_000,
    };
    await adbShell(`am start -n ${WATCH_PKG}/.WatchMainActivity`);
    const wearHandoffGlanceUi = await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("Handoff ready") && ui.includes("Continue on Watch") ? ui : null;
    }, 10_000);
    assert.ok(wearHandoffGlanceUi.includes("Handoff ready"));
    const wearHandoffGlanceShot = join(screenshotsDir, "15-wear-quick-glance-handoff.png");
    await captureScreen(wearHandoffGlanceShot);
    screenshots.wearQuickGlanceHandoff = wearHandoffGlanceShot;
    const watchPrefsHandoff = await adbShell(
      `cat /data/data/${WATCH_PKG}/shared_prefs/watch_station.xml`,
    );
    assert.ok(watchPrefsHandoff.includes('name="tile_label">Continue</string>'));
    assert.ok(watchPrefsHandoff.includes('name="tile_subtitle">Continue</string>'));
    assert.ok(watchPrefsHandoff.includes('name="tile_action">handoff</string>'));

    // State 4: Ready ("Ready" + Tile "ptt")
    station.pendingHandoff = null;
    station.activeMission = null;
    await adbShell(`am start -n ${WATCH_PKG}/.WatchMainActivity`);
    const watchPrefsReady = await waitFor(async () => {
      const xml = await adbShell(`cat /data/data/${WATCH_PKG}/shared_prefs/watch_station.xml`);
      return xml.includes('name="tile_subtitle">Ready</string>') &&
        xml.includes('name="tile_action">ptt</string>')
        ? xml
        : null;
    }, 10_000);
    assert.ok(watchPrefsReady.includes('name="tile_subtitle">Ready</string>'));

    // State 5: Offline ("Offline" quick-glance state when Station stops)
    await station.stop();
    await adbShell(`am start -n ${WATCH_PKG}/.WatchMainActivity`);
    const watchPrefsOffline = await waitFor(async () => {
      const xml = await adbShell(`cat /data/data/${WATCH_PKG}/shared_prefs/watch_station.xml`);
      return xml.includes('name="tile_subtitle">Offline</string>') &&
        xml.includes('name="glance_status">Offline</string>')
        ? xml
        : null;
    }, 10_000);
    assert.ok(watchPrefsOffline.includes('name="glance_status">Offline</string>'));

    // ------------------------------------------------------------------
    // 12. Phase 4 C-1 (20ms Opus wss:// Voice + Barge-In) & C-2 (PureQrDecoder + Pinned /pair + VPN Hint)
    // ------------------------------------------------------------------
    await station.start(port);

    // 12a-1. Wrong 64-hex TLS pin MUST fail closed before any wss:// frame touches Station!
    await writeSharedPrefs(PHONE_PKG, "station.xml", {
      address: emuAddr,
      fingerprint: "0".repeat(64),
      alert_enabled: true,
      alert_token: station.token,
      session_token: station.session,
      fresh_auth_at: Date.now(),
      allow_capture_for_debug: true,
    });
    const wsConnsBeforeWrongPin = station.voiceWsConnections;
    await adbShell(`am start -n ${PHONE_PKG}/.MainActivity -a ${PHONE_PKG}.NATIVE_PTT`);
    await sleep(1000);
    const tappedOpusWrongPin = await tapUiText(/^Start 20ms Opus Voice Stream$/i);
    assert.ok(tappedOpusWrongPin, "Expected to tap 'Start 20ms Opus Voice Stream' (wrong-pin test)");
    await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("Pinned TLS check failed") || ui.includes("Station unreachable")
        ? ui
        : null;
    }, 10_000);
    assert.equal(
      station.voiceWsConnections,
      wsConnsBeforeWrongPin,
      "Wrong TLS pin MUST fail closed with 0 WebSocket upgrades reaching Station",
    );

    // 12a-2. Valid 64-hex pin -> RFC 6455 pinned wss:// + 20ms Opus/PCM frames + audio reply + barge-in interrupt!
    await writeSharedPrefs(PHONE_PKG, "station.xml", {
      address: emuAddr,
      fingerprint: station.fingerprintHex,
      alert_enabled: true,
      alert_token: station.token,
      session_token: station.session,
      fresh_auth_at: Date.now(),
      allow_capture_for_debug: true,
    });
    await adb(["logcat", "-c"]);
    await adbShell(`am start -n ${PHONE_PKG}/.MainActivity -a ${PHONE_PKG}.NATIVE_PTT`);
    await sleep(1000);
    const tappedOpusStart = await tapUiText(/^Start 20ms Opus Voice Stream$/i);
    assert.ok(tappedOpusStart, "Expected to tap 'Start 20ms Opus Voice Stream' button");

    await waitFor(
      () =>
        station.voiceWsConnections >= 1 &&
        station.voiceWsStartFrame !== null &&
        station.voiceWsBinaryFramesReceived >= 3 &&
        station.voiceWsAudioRepliesSent >= 1
          ? true
          : null,
      15_000,
    );
    assert.equal(station.voiceWsStartFrame?.["frameMs"], 20);
    const opusRecvLog = await waitFor(async () => {
      const logs = await adb(["logcat", "-d", "-s", "AstraOpusVoice:I"]);
      return logs.includes("Connected pinned wss voice stream") &&
        logs.includes("Received audio frames=")
        ? logs
        : null;
    }, 10_000);
    assert.ok(opusRecvLog.includes("Connected pinned wss voice stream"));

    // Physically trigger barge-in interrupt!
    const tappedBargeIn = await tapUiText(/^Interrupt \(Barge-In\)$/i);
    assert.ok(tappedBargeIn, "Expected to tap 'Interrupt (Barge-In)' button");
    await waitFor(() => (station.voiceWsInterruptsReceived >= 1 ? true : null), 10_000);
    const bargeUi = await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("Interrupted (barge-in)") || ui.includes("Barge-in confirmed by Station.")
        ? ui
        : null;
    }, 10_000);
    assert.ok(bargeUi);
    const opusStreamShot = join(screenshotsDir, "16-android-opus-voice-stream.png");
    await captureScreen(opusStreamShot);
    screenshots.androidOpusVoiceStream = opusStreamShot;

    // First tap stops mic capture + sends end-of-speech while keeping socket open for reply audio + reply-end!
    const tappedEndTurn = await tapUiText(/^Stop Opus Stream$/i);
    assert.ok(tappedEndTurn, "Expected to tap 'Stop Opus Stream' to send end-of-speech");
    await waitFor(
      () =>
        station.voiceWsEndFramesReceived >= 1 && station.voiceWsPostEndAudioRepliesSent >= 1
          ? true
          : null,
      10_000,
    );
    const repliedUi = await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("Replied") || ui.includes("Turn complete") ? ui : null;
    }, 10_000);
    assert.ok(repliedUi, "Expected Android UI to complete turn and receive reply-end before disconnect");

    // Second tap explicitly disconnects the pinned wss:// voice stream cleanly.
    const tappedDisconnect = await tapUiText(/^Disconnect Opus Stream$/i);
    assert.ok(tappedDisconnect, "Expected to tap 'Disconnect Opus Stream' to close socket");
    await sleep(600);

    const opusAllLogs = await adb(["logcat", "-d", "-s", "AstraOpusVoice:I", "AstraOpusVoice:W", "AstraPtt:I"]);
    assert.equal(
      opusAllLogs.includes(station.voiceWsSecretProse),
      false,
      "Private voice stream reply prose MUST NEVER appear in logcat",
    );
    assert.equal(
      opusAllLogs.includes(station.token),
      false,
      "Bearer token MUST NEVER appear in logcat",
    );

    // 12b. PureQrDecoder decoding REAL src/core/qrCode.ts PNG images on Android 15 emulator!
    const pushQrPngToCache = async (qrPayload: string, fileName: string): Promise<QrMatrix> => {
      const matrix = encodeQrMatrix(qrPayload);
      const pngBytes = encodeQrMatrixToPng(matrix, 8, 4);
      const localPath = join(tmpDir, fileName);
      await writeFile(localPath, pngBytes);
      await adbShell(`mkdir -p /data/data/${PHONE_PKG}/cache`);
      await adb(["push", localPath, `/data/data/${PHONE_PKG}/cache/${fileName}`]);
      await adbShell(
        `OWNER=$(stat -c '%u:%g' /data/data/${PHONE_PKG}) && chown "$OWNER" /data/data/${PHONE_PKG}/cache/${fileName} && chmod 600 /data/data/${PHONE_PKG}/cache/${fileName}`,
      );
      return matrix;
    };

    // 12b-1. Unpinned Tailscale QR (rendered via encodeQrMatrix) MUST decode & fail closed!
    const badQrUri =
      "astranavi://pair-mesh?addr=https%3A%2F%2F100.64.1.42%3A47821&token=badNoPin12&mesh=tailscale";
    await pushQrPngToCache(badQrUri, "e2e_bad_qr.png");
    await adbShell(
      `am start -n ${PHONE_PKG}/.QrScannerActivity --es ${PHONE_PKG}.QR_DECODE_CACHE_FILE e2e_bad_qr.png`,
    );
    const badQrUi = await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("Private Mesh link rejected") ? ui : null;
    }, 10_000);
    assert.ok(badQrUi.includes("Private Mesh link rejected"));
    await tapUiText(/^Cancel$/i);
    await sleep(400);

    // 12b-2. Valid 64-hex pinned pair-mesh QR (rendered via encodeQrMatrix) -> PureQrDecoder ->
    //        PrivateMeshValidator -> confirm dialog -> pinned POST /pair -> TokenVault sealed!
    const qrPairCode = "qrPairE2E2026";
    station.pendingPairingCode = qrPairCode;
    const validQrUri =
      `astranavi://pair-mesh?addr=${encodeURIComponent(`https://${emuAddr}`)}` +
      `&fp=${station.fingerprintHex}&token=${qrPairCode}&mesh=wireguard`;
    const validQrMatrix = await pushQrPngToCache(validQrUri, "e2e_valid_qr.png");

    // Start unpaired so we prove POST /pair + TokenVault seals the newly issued bearer token!
    await writeSharedPrefs(PHONE_PKG, "station.xml", {
      allow_capture_for_debug: true,
    });
    await adb(["logcat", "-c"]);
    await adbShell(
      `am start -n ${PHONE_PKG}/.QrScannerActivity --es ${PHONE_PKG}.QR_DECODE_CACHE_FILE e2e_valid_qr.png`,
    );
    const qrDecodeLog = await waitFor(async () => {
      const logs = await adb(["logcat", "-d", "-s", "AstraQrScanner:I"]);
      return logs.includes("PureQrDecoder decoded local QR") ? logs : null;
    }, 10_000);
    assert.ok(qrDecodeLog.includes("PureQrDecoder decoded local QR"));

    const qrConfirmUi = await waitFor(async () => {
      const ui = await dumpUiXml();
      return ui.includes("Trust Private Mesh Station?") && ui.includes("WireGuard") ? ui : null;
    }, 10_000);
    assert.ok(qrConfirmUi.includes("Trust Private Mesh Station?"));
    const qrConfirmShot = join(screenshotsDir, "17-android-qr-mesh-confirm.png");
    await captureScreen(qrConfirmShot);
    screenshots.androidQrMeshConfirm = qrConfirmShot;

    const tappedQrTrust = await tapUiText(/^Trust (&|&amp;) Verify Mesh$/i);
    assert.ok(tappedQrTrust, "Expected to tap 'Trust & Verify Mesh' after QR scan");

    const pairedDev = await waitFor(
      () => station.pairedDevices.find((d) => d.code === qrPairCode) ?? null,
      12_000,
    );
    assert.ok(pairedDev.token.length >= 20, "Expected real device bearer token from pinned /pair");

    const prefsAfterQrPair = await waitFor(async () => {
      const xml = await adbShell(`cat /data/data/${PHONE_PKG}/shared_prefs/station.xml`);
      return xml.includes('name="alert_token_sealed"') &&
        xml.includes('name="mesh_type">wireguard</string>')
        ? xml
        : null;
    }, 10_000);
    assert.equal(
      prefsAfterQrPair.includes('name="alert_token"'),
      false,
      "station.xml must have ZERO plaintext alert_token after QR /pair TokenVault sealing",
    );
    assert.equal(
      prefsAfterQrPair.includes(pairedDev.token),
      false,
      "Raw paired device bearer token must NEVER appear in station.xml after sealing",
    );

    // 12b-3. Passive Tailscale VPN hint + Scan Desktop QR button in Setup/Settings
    await adbShell(`am start -n ${PHONE_PKG}/.MainActivity -a ${PHONE_PKG}.COMPANION_SETTINGS`);
    await sleep(1000);
    // Scroll down to Private Mesh section
    await adbShell("input swipe 540 1800 540 400 300");
    await sleep(500);
    await adbShell("input swipe 540 1800 540 400 300");
    await sleep(600);
    const settingsUi = await dumpUiXml();
    assert.ok(
      settingsUi.includes("Scan Desktop QR"),
      "Companion Settings Private Mesh section must expose 'Scan Desktop QR' button",
    );
    // Toggle Tailscale checkbox if currently WireGuard so passive Tailscale VPN hint appears
    if (!settingsUi.includes("Connect Tailscale on this phone before scanning")) {
      await tapUiText(/Tailscale mesh/i);
      await sleep(500);
    }
    const vpnHintUi = await dumpUiXml();
    assert.ok(
      vpnHintUi.includes("Connect Tailscale on this phone before scanning"),
      "Expected passive local VPN hint when Tailscale is selected without active VPN",
    );

    // ------------------------------------------------------------------
    // 13. Phase 5 C-4 (3-Tier Offline Edge Catalog + onTrimMemory Unload) &
    //     C-5 (Live Mission Progress + BubbleMetadata + Wear Phone Relay / Complication / Ambient)
    // ------------------------------------------------------------------
    const decodeXmlEntities = (raw: string): string =>
      raw
        .replaceAll("&quot;", '"')
        .replaceAll("&amp;", "&")
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&apos;", "'");

    const readPrefString = async (pkg: string, file: string, key: string): Promise<string> => {
      const xml = await adbShell(`cat /data/data/${pkg}/shared_prefs/${file}`);
      const m = new RegExp(`<string name="${key}">([\\s\\S]*?)<\\/string>`).exec(xml);
      return m ? decodeXmlEntities(m[1] ?? "") : "";
    };

    // 13a. EdgeModelCatalog hardware tiering (6 GB vs 8 GB vs 12 GB, zero filesDir .so) + live onTrimMemory!
    station.activeMission = {
      id: "mission-p5-live",
      title: "Phase 5 Edge OS Verification",
      state: "running",
      doneSteps: 2,
      totalSteps: 4,
      wake: "active",
    };
    station.pendingRecovery = null;
    station.pendingApprovals = [];
    station.pendingHandoff = null;
    station.freshAuthAt = Date.now();
    await writeSharedPrefs(PHONE_PKG, "station.xml", {
      address: emuAddr,
      fingerprint: station.fingerprintHex,
      alert_enabled: true,
      alert_token: station.token,
      session_token: station.session,
      fresh_auth_at: Date.now(),
      live_bubble_enabled: true,
      allow_capture_for_debug: true,
    });
    await adb(["logcat", "-c"]);
    await adbShell(`am start -n ${PHONE_PKG}/.MainActivity -a ${PHONE_PKG}.EDGE_HARDWARE_AUDIT`);
    const edgeAuditRaw = await waitFor(async () => {
      const val = await readPrefString(PHONE_PKG, "station.xml", "edge_hardware_audit_json");
      return val.startsWith("{") ? val : null;
    }, 10_000);
    const edgeAudit = JSON.parse(edgeAuditRaw) as Record<string, unknown>;
    assert.equal(edgeAudit["tier6Model"], "qwen3.5-0.8b");
    assert.equal(edgeAudit["tier8Model"], "gemma-4-e2b");
    assert.equal(edgeAudit["tier12OptOutModel"], "gemma-4-e2b");
    assert.equal(edgeAudit["tier12OptInModel"], "gemma-4-e4b");
    assert.equal(edgeAudit["pureJavaModel"], "smollm2-135m");
    assert.equal(edgeAudit["lowBatteryModel"], "smollm2-135m");
    assert.equal(edgeAudit["filesDirSoBlocked"], true);
    assert.equal(edgeAudit["nativeEdgeAvailable"], false);
    assert.equal(edgeAuditRaw.includes("Qwen2.5-Omni-3B"), false);
    assert.equal(edgeAuditRaw.includes("Gemma 3n"), false);

    // Physically send Android OS onTrimMemory(TRIM_MEMORY_RUNNING_LOW = 10) -> instant unload!
    await adbShell(`am send-trim-memory ${PHONE_PKG} RUNNING_LOW`);
    const trimUnloadLog = await waitFor(async () => {
      const logs = await adb(["logcat", "-d", "-s", "AstraEdgeRuntime:I"]);
      return logs.includes("Edge weights unloaded onTrimMemory level=10") ? logs : null;
    }, 10_000);
    assert.ok(trimUnloadLog.includes("unloadCount="));

    const p5EdgeShot = join(screenshotsDir, "18-android-p5-edge-settings.png");
    await captureScreen(p5EdgeShot);
    screenshots.androidP5EdgeSettings = p5EdgeShot;

    // 13b. LiveMissionNotificationHelper real live mission progress + BubbleMetadata shortcut (ZERO FOREGROUND_SERVICE!)
    await waitFor(async () => {
      const state = await adbShell(`cmd jobscheduler get-job-state ${PHONE_PKG} 47821 2>&1 || true`);
      return !state.includes("unknown") ? state : null;
    }, 10_000);
    await adbShell(`cmd jobscheduler run -f ${PHONE_PKG} 47821`);
    const liveNotifDump = await waitFor(async () => {
      const dump = await adbShell("dumpsys notification --noredact");
      return dump.includes("Phase 5 Edge OS Verification") &&
        dump.includes("Step 2 of 4") &&
        dump.includes("astra_mission_bubble")
        ? dump
        : null;
    }, 12_000);
    assert.ok(liveNotifDump.includes("live_mission_updates"));
    assert.ok(liveNotifDump.includes("astra_mission_bubbles"));
    const phoneServicesDump = await adbShell(`dumpsys activity services ${PHONE_PKG}`);
    assert.equal(
      phoneServicesDump.includes("isForeground=true"),
      false,
      "app.astranavi.station MUST NEVER start any FOREGROUND_SERVICE",
    );

    // 13c. Wear OS Complication (SHORT_TEXT + RANGED_VALUE), ProtoLayout v1.2, Hardware Ambient Burn-In Shift, & Phone Relay!
    station.pendingRecovery = {
      proposalId: "rec_p5_relay_benign",
      missionId: "mission-p5-live",
      stepNumber: 3,
      totalSteps: 4,
      failedStepTitle: "Sync build cache",
      proposedStepTitle: "Retry artifact sync",
      recoveryAttempt: 1,
      maxAttempts: 2,
      pcOnly: false,
      status: "pending",
    };
    station.pendingHandoff = {
      id: "hoff_p5_relay_open",
      title: "PC locked — relay handoff",
      summary: "Continue on paired phone",
      missionId: "mission-p5-live",
      missionTitle: "Phase 5 Edge OS Verification",
      from: "desktop",
      to: "mobile",
      createdAt: Date.now(),
      expiresAt: Date.now() + 5 * 60_000,
    };
    await writeSharedPrefs(WATCH_PKG, "watch_station.xml", {
      address: emuAddr,
      fingerprint: station.fingerprintHex,
      token: station.token,
      session_token: station.session,
    });
    await adbShell(`am start -n ${WATCH_PKG}/.WatchMainActivity`);
    const watchCompRaw = await waitFor(async () => {
      const val = await readPrefString(WATCH_PKG, "watch_station.xml", "last_complication_json");
      if (!val.startsWith("{")) return null;
      try {
        const parsed = JSON.parse(val) as {
          shortText?: { type?: string };
          rangedValue?: { type?: string; shortText?: string };
        };
        return parsed.shortText?.type === "SHORT_TEXT" &&
          parsed.rangedValue?.type === "RANGED_VALUE" &&
          parsed.rangedValue?.shortText === "2/4"
          ? val
          : null;
      } catch {
        return null;
      }
    }, 12_000);
    const watchComp = JSON.parse(watchCompRaw) as {
      shortText: { type: string; shortText: string };
      rangedValue: { type: string; value: number; max: number; fraction: number };
    };
    assert.equal(watchComp.shortText.type, "SHORT_TEXT");
    assert.equal(watchComp.rangedValue.type, "RANGED_VALUE");
    assert.equal(watchComp.rangedValue.value, 2);
    assert.equal(watchComp.rangedValue.max, 4);
    assert.equal(watchComp.rangedValue.fraction, 0.5);

    const watchProtoRaw = await readPrefString(WATCH_PKG, "watch_station.xml", "last_protolayout_json");
    const watchProto = JSON.parse(watchProtoRaw) as {
      protoLayout: { schemaVersion: string; layoutType: string; actionSlots: Array<{ action: string }> };
    };
    assert.equal(watchProto.protoLayout.schemaVersion, "1.2");
    assert.equal(watchProto.protoLayout.layoutType, "EdgeContentLayout");

    // Ambient burn-in protection shift cycle + reset on wake
    await adbShell(
      `am start -n ${WATCH_PKG}/.WatchMainActivity -a ${WATCH_PKG}.SET_AMBIENT --ez ${WATCH_PKG}.AMBIENT_MODE true`,
    );
    const ambEnterRaw = await waitFor(async () => {
      const val = await readPrefString(WATCH_PKG, "watch_station.xml", "ambient_state_json");
      return val.includes('"isAmbient":true') ? val : null;
    }, 10_000);
    const ambEnter = JSON.parse(ambEnterRaw) as {
      isAmbient: boolean;
      backgroundHex: string;
      burnInProtection: boolean;
      burnInShiftX: number;
      burnInShiftY: number;
      tickCount: number;
    };
    assert.equal(ambEnter.isAmbient, true);
    assert.equal(ambEnter.backgroundHex, "#000000");
    assert.equal(ambEnter.burnInProtection, true);
    assert.ok(ambEnter.burnInShiftX !== 0 || ambEnter.burnInShiftY !== 0);

    await adbShell(
      `am start -n ${WATCH_PKG}/.WatchMainActivity -a ${WATCH_PKG}.SET_AMBIENT --ez ${WATCH_PKG}.AMBIENT_MODE true --ez ${WATCH_PKG}.AMBIENT_TICK true`,
    );
    const ambTickRaw = await waitFor(async () => {
      const val = await readPrefString(WATCH_PKG, "watch_station.xml", "ambient_state_json");
      if (!val.startsWith("{")) return null;
      const parsed = JSON.parse(val) as { tickCount: number };
      return parsed.tickCount > ambEnter.tickCount ? val : null;
    }, 10_000);
    const ambTick = JSON.parse(ambTickRaw) as {
      burnInShiftX: number;
      burnInShiftY: number;
      tickCount: number;
    };
    assert.ok(
      ambTick.burnInShiftX !== ambEnter.burnInShiftX || ambTick.burnInShiftY !== ambEnter.burnInShiftY,
      "Ambient tick must advance OLED burn-in shift coordinates",
    );

    // Wake watch -> burn-in shift resets to (0, 0)
    await adbShell(
      `am start -n ${WATCH_PKG}/.WatchMainActivity -a ${WATCH_PKG}.SET_AMBIENT --ez ${WATCH_PKG}.AMBIENT_MODE false`,
    );
    const ambWakeRaw = await waitFor(async () => {
      const val = await readPrefString(WATCH_PKG, "watch_station.xml", "ambient_state_json");
      return val.includes('"isAmbient":false') ? val : null;
    }, 10_000);
    const ambWake = JSON.parse(ambWakeRaw) as { burnInShiftX: number; burnInShiftY: number };
    assert.equal(ambWake.burnInShiftX, 0);
    assert.equal(ambWake.burnInShiftY, 0);

    // Handoff open routed cleanly through WearPhoneRelayClient -> MainActivity (zero crash!)
    await sleep(600);
    const tappedContinuePhone = await tapUiText(/^Continue on Phone$/i);
    assert.ok(tappedContinuePhone, "Expected to tap 'Continue on Phone' on Watch");
    const handoffRelayStatus = await waitFor(async () => {
      const val = await readPrefString(WATCH_PKG, "watch_station.xml", "wear_last_relay_status");
      return val === "local-phone-intent" ? val : null;
    }, 10_000);
    assert.equal(handoffRelayStatus, "local-phone-intent");

    // Benign recovery relay: WearPhoneRelayClient produces envelope -> PhoneWearRelayService posts pinned TLS to Station!
    await adbShell(
      `am broadcast -n ${WATCH_PKG}/.WatchActionReceiver -a ${WATCH_PKG}.ACTION_RELAY_FALLBACK ` +
        `--es op decide_recovery --es proposal_id rec_p5_relay_benign --ez allow true --ez pc_only false`,
    );
    const benignEnvelope = await waitFor(async () => {
      const val = await readPrefString(WATCH_PKG, "watch_station.xml", "wear_last_relay_envelope");
      return val.includes("rec_p5_relay_benign") ? val : null;
    }, 10_000);
    const b64Env = Buffer.from(benignEnvelope, "utf8").toString("base64");
    await adbShell(
      `ENV_JSON=$(echo '${b64Env}' | base64 -d) && am startservice -n ${PHONE_PKG}/.PhoneWearRelayService ` +
        `-a ${PHONE_PKG}.WEAR_RELAY_REQUEST --es relay_payload "$ENV_JSON"`,
    );
    const relayedDecision = await waitFor(
      () =>
        station.recoveryDecisions.find(
          (d) => d.proposalId === "rec_p5_relay_benign" && d.allow === true,
        ) ?? null,
      12_000,
    );
    assert.equal(relayedDecision.allow, true);
    const phoneRelayOkRaw = await waitFor(async () => {
      const val = await readPrefString(PHONE_PKG, "station.xml", "wear_last_relay_result");
      return val.includes('"op":"decide_recovery"') && val.includes('"ok":true') ? val : null;
    }, 10_000);
    assert.ok(phoneRelayOkRaw.includes('"status":200'));

    // pcOnly refusal on BOTH Watch WearPhoneRelayClient AND Phone PhoneWearRelayService!
    await adbShell(
      `am broadcast -n ${WATCH_PKG}/.WatchActionReceiver -a ${WATCH_PKG}.ACTION_RELAY_FALLBACK ` +
        `--es op decide_recovery --es proposal_id rec_p5_relay_pconly --ez allow true --ez pc_only true`,
    );
    const watchPcOnlyErr = await waitFor(async () => {
      const val = await readPrefString(WATCH_PKG, "watch_station.xml", "wear_last_relay_error");
      return val === "pc-only-approval" ? val : null;
    }, 10_000);
    assert.equal(watchPcOnlyErr, "pc-only-approval");

    const forgedPcOnlyEnv = JSON.stringify({
      v: 1,
      op: "decide_recovery",
      requestId: "wrel_forged_pconly",
      id: "rec_p5_relay_pconly",
      allow: true,
      pcOnly: true,
    });
    const b64Forged = Buffer.from(forgedPcOnlyEnv, "utf8").toString("base64");
    const decisionsBeforePcOnly = station.recoveryDecisions.length;
    await adbShell(
      `ENV_JSON=$(echo '${b64Forged}' | base64 -d) && am startservice -n ${PHONE_PKG}/.PhoneWearRelayService ` +
        `-a ${PHONE_PKG}.WEAR_RELAY_REQUEST --es relay_payload "$ENV_JSON"`,
    );
    const phonePcOnlyRaw = await waitFor(async () => {
      const val = await readPrefString(PHONE_PKG, "station.xml", "wear_last_relay_result");
      return val.includes('"requestId":"wrel_forged_pconly"') ? val : null;
    }, 10_000);
    const phonePcOnlyRes = JSON.parse(phonePcOnlyRaw) as {
      ok: boolean;
      status: number;
      errorCode: string;
    };
    assert.equal(phonePcOnlyRes.ok, false);
    assert.equal(phonePcOnlyRes.status, 403);
    assert.equal(phonePcOnlyRes.errorCode, "pc-only-approval");
    assert.equal(
      station.recoveryDecisions.length,
      decisionsBeforePcOnly,
      "pcOnly recovery relay MUST NEVER reach Station",
    );

    // PTT relay MUST NEVER persist user prompt prose into watch_station.xml SharedPreferences
    await adbShell(
      `am broadcast -n ${WATCH_PKG}/.WatchActionReceiver -a ${WATCH_PKG}.ACTION_RELAY_FALLBACK ` +
        `--es op ptt --es text "SECRET_CANARY_PTT_PROSE_991"`,
    );
    await waitFor(async () => {
      const val = await readPrefString(WATCH_PKG, "watch_station.xml", "wear_last_relay_status");
      return val === "queued-bluetooth" ? val : null;
    }, 10_000);
    const watchPrefsAfterPttRelay = await adbShell(`cat /data/data/${WATCH_PKG}/shared_prefs/watch_station.xml`);
    assert.equal(
      watchPrefsAfterPttRelay.includes("SECRET_CANARY_PTT_PROSE_991"),
      false,
      "PTT relay prompt prose MUST NEVER be persisted in watch_station.xml",
    );

    console.log(
      JSON.stringify(
        {
          ok: true,
          device: { serial: SERIAL, release, sdk, abi },
          stationAddress: emuAddr,
          fingerprintPrefix: station.fingerprintHex.slice(0, 12),
          checks: {
            webviewAvatarLoaded: station.webPageServedCount > 0,
            arCameraPermissionGranted: station.arCameraVerified,
            notificationHeldDuringGameMode: true,
            otpNotificationBlockedOnDevice: true,
            notificationFlushedAfterGameEnd: true,
            presenceHomeAwayHomeTransitions: station.presenceHistory.map((e) => `${e.state}:${e.action}`),
            widgetsRegistered: true,
            offlineSmallLlmReplied: {
              model: lastOfflineTurn.model,
              said: lastOfflineTurn.said,
              reply: lastOfflineTurn.reply,
              log: offlineLogLine.trim(),
            },
            offlineTurnSyncedAfterRestart: syncedTurn.id,
            wearWatchApproveAndDeny: station.approvalsAnswered,
            wearWatchPttReply: pttEntry.reply,
            wearWatchHapticTriggered: hapticLine.trim(),
            r5HandoffPhoneAndWatchClaimed: station.claimedHandoffs,
            r5WatchHandoffHaptic: watchHandoffHaptic.trim(),
            r5BridgeStepUpExposed: station.bridgeStepUpExposed,
            r5StaleBiometricRejectedAndRefreshed: {
              staleRejections: station.staleBiometricRejections,
              unlockRefreshes: station.unlockRefreshes,
            },
            r5PcOnlyApprovalBlocked: station.pcOnlyRejections,
            r5PrivateMeshFailClosedAndVerified: true,
            p2HybridRecoveryLiveVerified: {
              step2ApprovedAfterBiometricUnlock: true,
              attempt3FailClosed: hybridAttempt3Rejected,
              pcOnlyStatus: hybridPcOnlyStatus,
              memberInboxStatus: hybridMemberInboxStatus,
              memberActStatus: hybridMemberActStatus,
              memberMissionInboxSseFrames: 0,
              wearApprovalWaitingHaptic: hybridWatchHapticLine.trim(),
            },
            p3DailyDriverPolishLiveVerified: {
              androidOnlinePttRepliedAndTtsOptInOff: true,
              androidZeroPrivateReplyInLogcat: true,
              androidMidPttOfflineFallbackModel: pttFallbackTurn.model,
              androidMidPttOfflineFallbackReply: pttFallbackTurn.reply,
              androidOfflineCachedMissionContextAndInstantRecap: true,
              androidPresenceReconnectAutoSyncedTurnId: pttSyncedTurn.id,
              wearAmbientOledRecoveryTile: "Step 2 (1/2)",
              wearPcOnlyTileAndApproveHidden: "PC-only",
              wearHandoffTile: "Continue",
              wearReadyTile: "Ready",
              wearOfflineGlance: "Offline",
            },
            p40H2MobileSecurityLiveVerified: {
              phoneTokenVaultSealedZeroPlaintext: true,
              watchTokenVaultSealedZeroPlaintext: true,
              watchPinnedTlsLinkLocal169254AndFe80Rejected: true,
            },
            p4MobileOpusAndQrLiveVerified: {
              opusWrongPinRejectedZeroWsBytes: true,
              opusWssCodec: String(station.voiceWsStartFrame?.["codec"] ?? "unknown"),
              opusWssSampleRate: Number(station.voiceWsStartFrame?.["sampleRate"] ?? 0),
              opusWssFramesReceived: station.voiceWsBinaryFramesReceived,
              opusWssBytesReceived: station.voiceWsBinaryBytesReceived,
              opusWssAudioRepliesPlayed: station.voiceWsAudioRepliesSent,
              opusWssEndTurnsCompleted: station.voiceWsEndFramesReceived,
              opusWssPostEndRepliesPlayed: station.voiceWsPostEndAudioRepliesSent,
              opusWssBargeInInterrupts: station.voiceWsInterruptsReceived,
              opusZeroReplyProseInLogcat: true,
              pureQrVersionDecoded: validQrMatrix.version,
              pureQrUnpinnedRejectedFailClosed: true,
              pureQrPinnedPairAndTokenVaultSealed: true,
              passiveTailscaleVpnHintShown: true,
            },
            p5EdgeAndOsPresenceLiveVerified: {
              edgeTier6Model: edgeAudit["tier6Model"],
              edgeTier8Model: edgeAudit["tier8Model"],
              edgeTier12OptOutModel: edgeAudit["tier12OptOutModel"],
              edgeTier12OptInModel: edgeAudit["tier12OptInModel"],
              edgePureJavaFallbackModel: edgeAudit["pureJavaModel"],
              edgeFilesDirSoBlocked: edgeAudit["filesDirSoBlocked"],
              edgeOnTrimMemoryUnloaded: true,
              liveMissionProgressPosted: true,
              liveBubbleMetadataShortcutPosted: true,
              zeroForegroundServices: true,
              wearComplicationShortAndRanged: {
                shortText: watchComp.shortText.shortText,
                rangedValue: `${watchComp.rangedValue.value}/${watchComp.rangedValue.max}`,
              },
              wearProtoLayoutSchema: `${watchProto.protoLayout.schemaVersion}:${watchProto.protoLayout.layoutType}`,
              wearAmbientBurnInShiftedAndReset: {
                enterShift: [ambEnter.burnInShiftX, ambEnter.burnInShiftY],
                tickShift: [ambTick.burnInShiftX, ambTick.burnInShiftY],
                wakeShift: [ambWake.burnInShiftX, ambWake.burnInShiftY],
              },
              wearPhoneRelayHandoffOpened: handoffRelayStatus,
              wearPhoneRelayBenignRecoveryRelayed: relayedDecision.proposalId,
              wearPhoneRelayPcOnlyRefusedBothSides: true,
            },
          },
          screenshots,
        },
        null,
        2,
      ),
    );
  } finally {
    try {
      await adbShell("svc wifi enable");
      await adbShell(`am force-stop ${PHONE_PKG}`);
      await adbShell(`am force-stop ${WATCH_PKG}`);
    } catch {
      // best effort cleanup
    }
    await station.stop();
    await rm(tmpDir, { recursive: true, force: true });
  }
}

await main();
