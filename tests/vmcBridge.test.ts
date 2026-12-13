import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo, Socket as NetSocket } from "node:net";
import { resolve } from "node:path";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildVmcFrameBundle,
  buildVtsParameterValues,
  decodeOscPacket,
  encodeOscBundle,
  encodeOscMessage,
  encodeOscString,
  eulerToQuaternion,
  registerVmcBridgeIpc,
  VmcBridge,
  type OscBundle,
  type OscMessage,
  type VmcBridgeIpcMainLike,
} from "../src/core/vmcBridge.ts";
import {
  clampUnitWeight,
  createDefaultVmcBridgeConfig,
  validateLoopbackHost,
  validateLoopbackPort,
  validateLoopbackWsUrl,
  VMC_BRIDGE_CHANNELS,
  type VmcAvatarFrame,
} from "../src/shared/vmcBridgeIpc.ts";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined.`);
  }
  return value;
}

/** Encodes an unmasked RFC 6455 server-to-client frame for our live loopback mock VTS server. */
function encodeServerWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.byteLength;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/** Parses masked RFC 6455 client-to-server frames on the mock loopback VTS server. */
function parseMaskedClientFrames(
  buf: Buffer,
): { frames: Array<{ opcode: number; payload: Buffer }>; rest: Buffer } {
  const frames: Array<{ opcode: number; payload: Buffer }> = [];
  let offset = 0;
  while (buf.byteLength - offset >= 6) {
    const b0 = buf[offset] ?? 0;
    const b1 = buf[offset + 1] ?? 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    if (!masked) throw new Error("RFC 6455 violation: client frame was not masked.");
    let len = b1 & 0x7f;
    let headerLen = 2;
    if (len === 126) {
      if (buf.byteLength - offset < 8) break;
      len = buf.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (len === 127) {
      if (buf.byteLength - offset < 14) break;
      len = Number(buf.readBigUInt64BE(offset + 2));
      headerLen = 10;
    }
    if (buf.byteLength - offset < headerLen + 4 + len) break;
    const mask = buf.subarray(offset + headerLen, offset + headerLen + 4);
    const dataStart = offset + headerLen + 4;
    const payload = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i += 1) {
      payload[i] = (buf[dataStart + i] ?? 0) ^ (mask[i & 3] ?? 0);
    }
    frames.push({ opcode, payload });
    offset = dataStart + len;
  }
  return { frames, rest: buf.subarray(offset) };
}

interface RecordedVtsRequest {
  messageType: string;
  requestID: string;
  data: Record<string, unknown>;
}

interface MockVtsServerHandle {
  url: string;
  port: number;
  requests: RecordedVtsRequest[];
  disconnectCount: number;
  close(): Promise<void>;
}

async function startMockLoopbackVtsServer(options: {
  issuedToken?: string;
  rejectAuthWithTokenEcho?: boolean;
} = {}): Promise<MockVtsServerHandle> {
  const issuedToken = options.issuedToken ?? "vts-live-secret-token-9f4e2a1b";
  const requests: RecordedVtsRequest[] = [];
  const activeSockets = new Set<NetSocket>();
  let disconnectCount = 0;

  const server: Server = createServer((_req, res) => {
    res.writeHead(426, { "Content-Type": "text/plain" });
    res.end("Upgrade Required");
  });

  server.on("upgrade", (req: IncomingMessage, socket: NetSocket, head: Buffer) => {
    const key = String(req.headers["sec-websocket-key"] ?? "").trim();
    const accept = createHash("sha1")
      .update(`${key}${WS_MAGIC_GUID}`, "ascii")
      .digest("base64");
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

    activeSockets.add(socket);
    let buf: Buffer = head.byteLength > 0 ? Buffer.from(head) : Buffer.alloc(0);

    socket.on("close", () => {
      activeSockets.delete(socket);
      disconnectCount += 1;
    });
    // The bridge's hard stop destroys its socket at once, possibly with this server's replies
    // still unread; on Windows that arrives here as ECONNRESET. "close" still follows.
    socket.on("error", () => {});

    socket.on("data", (chunk: Buffer) => {
      buf = buf.byteLength === 0 ? chunk : Buffer.concat([buf, chunk]);
      const parsed = parseMaskedClientFrames(buf);
      buf = parsed.rest;
      for (const frame of parsed.frames) {
        if (frame.opcode === 0x8) {
          try {
            socket.write(encodeServerWsFrame(0x8, Buffer.alloc(0)));
          } catch {
            // ignore
          }
          socket.end();
          continue;
        }
        if (frame.opcode !== 0x1) continue;
        const msg = JSON.parse(frame.payload.toString("utf8")) as {
          requestID: string;
          messageType: string;
          data: Record<string, unknown>;
        };
        requests.push({
          requestID: msg.requestID,
          messageType: msg.messageType,
          data: msg.data,
        });

        let reply: Record<string, unknown>;
        if (msg.messageType === "AuthenticationTokenRequest") {
          reply = {
            apiName: "VTubeStudioPublicAPI",
            apiVersion: "1.0",
            requestID: msg.requestID,
            messageType: "AuthenticationTokenResponse",
            data: { authenticationToken: issuedToken },
          };
        } else if (msg.messageType === "AuthenticationRequest") {
          const provided = String(msg.data["authenticationToken"] ?? "");
          if (options.rejectAuthWithTokenEcho) {
            reply = {
              apiName: "VTubeStudioPublicAPI",
              apiVersion: "1.0",
              requestID: msg.requestID,
              messageType: "APIError",
              data: {
                errorID: 50,
                message: `Denied authentication for "${provided}"`,
              },
            };
          } else {
            reply = {
              apiName: "VTubeStudioPublicAPI",
              apiVersion: "1.0",
              requestID: msg.requestID,
              messageType: "AuthenticationResponse",
              data: {
                authenticated: provided === issuedToken,
                reason: provided === issuedToken ? "ok" : "bad token",
              },
            };
          }
        } else if (msg.messageType === "InjectParameterDataRequest") {
          reply = {
            apiName: "VTubeStudioPublicAPI",
            apiVersion: "1.0",
            requestID: msg.requestID,
            messageType: "InjectParameterDataResponse",
            data: {},
          };
        } else {
          reply = {
            apiName: "VTubeStudioPublicAPI",
            apiVersion: "1.0",
            requestID: msg.requestID,
            messageType: "APIError",
            data: { errorID: 1, message: `Unsupported messageType ${msg.messageType}` },
          };
        }
        socket.write(encodeServerWsFrame(0x1, Buffer.from(JSON.stringify(reply), "utf8")));
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address() as AddressInfo;

  return {
    url: `ws://127.0.0.1:${addr.port}`,
    port: addr.port,
    requests,
    get disconnectCount() {
      return disconnectCount;
    },
    async close(): Promise<void> {
      for (const s of activeSockets) {
        s.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

async function waitForCount(
  getter: () => number,
  target: number,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (getter() < target) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for count ${target} (got ${getter()}).`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

const activeClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeClosers.length > 0) {
    const fn = activeClosers.pop();
    if (fn) await fn().catch(() => {});
  }
});

describe("A-8 Loopback VMC / VTube-Studio Bridge", () => {
  describe("Strict loopback-only validation & opt-in defaults", () => {
    it("defaults to opt-in disabled and loopback-only targets", () => {
      const cfg = createDefaultVmcBridgeConfig();
      expect(cfg.enabled).toBe(false);
      expect(cfg.vmcHost).toBe("127.0.0.1");
      expect(cfg.vmcPort).toBe(39539);
      expect(cfg.vtsUrl).toBe("ws://127.0.0.1:8001");

      const bridge = new VmcBridge();
      const status = bridge.getStatus();
      expect(status.enabled).toBe(false);
      expect(status.handsOff).toBe(false);
      expect(status.vmcTarget.active).toBe(false);
      expect(status.vtsTarget.connected).toBe(false);
    });

    it("accepts ONLY exact loopback hosts (127.0.0.1, ::1, [::1], localhost pinned to 127.0.0.1)", () => {
      expect(validateLoopbackHost("127.0.0.1")).toEqual({
        ok: true,
        normalizedHost: "127.0.0.1",
        family: 4,
        resolvedAddress: "127.0.0.1",
      });
      expect(validateLoopbackHost("::1")).toEqual({
        ok: true,
        normalizedHost: "::1",
        family: 6,
        resolvedAddress: "::1",
      });
      expect(validateLoopbackHost("[::1]")).toEqual({
        ok: true,
        normalizedHost: "::1",
        family: 6,
        resolvedAddress: "::1",
      });
      expect(validateLoopbackHost("localhost")).toEqual({
        ok: true,
        normalizedHost: "localhost",
        family: 4,
        resolvedAddress: "127.0.0.1",
      });
      expect(validateLoopbackHost("LOCALHOST")).toEqual({
        ok: true,
        normalizedHost: "localhost",
        family: 4,
        resolvedAddress: "127.0.0.1",
      });
    });

    it("rejects non-loopback hosts, wildcard binds, LAN IPs, IPv4-mapped IPv6, obfuscated IPs, and hostnames fail-closed", async () => {
      const forbiddenHosts = [
        "0.0.0.0",
        "::",
        "[::]",
        "0:0:0:0:0:0:0:0",
        "192.168.1.1",
        "192.168.0.42",
        "10.0.0.1",
        "172.16.0.5",
        "169.254.169.254",
        "::ffff:192.168.1.1",
        "[::ffff:192.168.1.1]",
        "::ffff:127.0.0.1",
        "127.0.0.2",
        "127.1",
        "0177.0.0.1",
        "2130706433",
        "8.8.8.8",
        "1.1.1.1",
        "example.com",
        "localhost.evil.com",
        "localhost.",
        "::1%lo",
        "127.0.0.1\r\n",
        "",
        "   ",
      ];
      for (const host of forbiddenHosts) {
        const res = validateLoopbackHost(host);
        expect(res.ok, `Expected host "${host}" to be rejected`).toBe(false);
      }

      const forbiddenUrls = [
        "ws://0.0.0.0:8001",
        "ws://[::]:8001",
        "ws://192.168.1.25:8001",
        "ws://10.0.0.8:8001",
        "ws://[::ffff:192.168.1.1]:8001",
        "ws://2130706433:8001",
        "ws://0x7f000001:8001",
        "ws://127.1:8001",
        "ws://example.com:8001",
        "ws://user:secret@127.0.0.1:8001",
        "http://127.0.0.1:8001",
        "https://127.0.0.1:8001",
        "wss://127.0.0.1:8001",
        "ws://127.0.0.1:0",
        "ws://127.0.0.1:99999",
      ];
      for (const url of forbiddenUrls) {
        const res = validateLoopbackWsUrl(url);
        expect(res.ok, `Expected URL "${url}" to be rejected`).toBe(false);
      }

      const bridge = new VmcBridge();
      await expect(bridge.configure({ vmcHost: "192.168.1.50" })).rejects.toThrow(/non-loopback/i);
      await expect(bridge.configure({ vmcHost: "::ffff:192.168.1.1" })).rejects.toThrow(
        /non-loopback/i,
      );
      await expect(bridge.configure({ vtsUrl: "ws://10.0.0.5:8001" })).rejects.toThrow(
        /non-loopback/i,
      );
      expect(validateLoopbackPort(0).ok).toBe(false);
      expect(validateLoopbackPort(65536).ok).toBe(false);
      expect(validateLoopbackPort(8001)).toEqual({ ok: true, value: 8001 });
    });

    it("keeps src/shared/vmcBridgeIpc.ts strictly renderer/preload-safe (zero electron or node:* imports)", () => {
      const sharedPath = resolve(import.meta.dirname, "..", "src", "shared", "vmcBridgeIpc.ts");
      const source = readFileSync(sharedPath, "utf8");
      expect(source).not.toMatch(/from\s+["'](?:electron|node:[^"']+)["']/);
      expect(source).not.toMatch(/\brequire\(\s*["'](?:electron|node:[^"']+)["']\s*\)/);
    });
  });

  describe("Pure-TS OSC 1.0 encoder & VMC quaternion math", () => {
    it("encodes 4-byte null-padded OSC strings, messages, and #bundles cleanly", () => {
      expect(encodeOscString("").byteLength).toBe(4);
      expect(encodeOscString("abc").byteLength).toBe(4);
      expect(encodeOscString("Head").byteLength).toBe(8);
      expect(encodeOscString("/VMC/Ext/T").byteLength).toBe(12);

      const m1 = encodeOscMessage("/VMC/Ext/Blend/Val", [
        { type: "s", value: "Blink" },
        { type: "f", value: 0.75 },
      ]);
      const m2 = encodeOscMessage("/test/int", [
        { type: "i", value: -42 },
        { type: "b", value: new Uint8Array([1, 2, 3]) },
      ]);
      const bundleBuf = encodeOscBundle([m1, m2], 1n);
      const decoded = decodeOscPacket(bundleBuf) as OscBundle;
      expect(decoded.kind).toBe("bundle");
      expect(decoded.timetag).toBe(1n);
      expect(decoded.elements).toHaveLength(2);

      const d1 = decoded.elements[0] as OscMessage;
      expect(d1.address).toBe("/VMC/Ext/Blend/Val");
      expect(d1.args[0]).toEqual({ type: "s", value: "Blink" });
      expect(d1.args[1]?.type).toBe("f");
      expect((d1.args[1] as { type: "f"; value: number }).value).toBeCloseTo(0.75, 5);

      const d2 = decoded.elements[1] as OscMessage;
      expect(d2.args[0]).toEqual({ type: "i", value: -42 });
      expect(d2.args[1]).toEqual({ type: "b", value: new Uint8Array([1, 2, 3]) });
    });

    it("produces normalized unit quaternions and clamps blendshape weights to [0, 1]", () => {
      const identity = eulerToQuaternion({ yaw: 0, pitch: 0, roll: 0 });
      expect(identity).toEqual({ x: 0, y: 0, z: 0, w: 1 });

      const q = eulerToQuaternion({ yaw: 0.4, pitch: -0.25, roll: 0.15 });
      const norm = Math.hypot(q.x, q.y, q.z, q.w);
      expect(norm).toBeCloseTo(1, 6);

      expect(clampUnitWeight(-0.5)).toBe(0);
      expect(clampUnitWeight(1.8)).toBe(1);
      expect(clampUnitWeight(Number.NaN)).toBe(0);
      expect(clampUnitWeight(0.42)).toBeCloseTo(0.42, 6);

      const bundle = decodeOscPacket(
        buildVmcFrameBundle({
          blink: 2.5,
          blinkLeft: -1,
          visemes: { A: 1.4, I: -0.2 },
          timestampSec: 12.5,
        }),
      ) as OscBundle;
      const blendVals = bundle.elements.filter(
        (el): el is OscMessage => el.kind === "message" && el.address === "/VMC/Ext/Blend/Val",
      );
      const map = new Map(
        blendVals.map((m) => [
          (m.args[0] as { type: "s"; value: string }).value,
          (m.args[1] as { type: "f"; value: number }).value,
        ]),
      );
      expect(map.get("Blink")).toBe(1);
      expect(map.get("Blink_L")).toBe(0);
      expect(map.get("A")).toBe(1);
      expect(map.get("I")).toBe(0);
    });
  });

  describe("Live 127.0.0.1 UDP VMC & WebSocket VTube Studio loopback verification", () => {
    it("streams decoded VMC OSC #bundle packets over a real 127.0.0.1 UDP socket", async () => {
      const received: Buffer[] = [];
      const udpServer = createSocket("udp4");
      activeClosers.push(
        () =>
          new Promise<void>((res) => {
            try {
              udpServer.close(() => res());
            } catch {
              res();
            }
          }),
      );
      udpServer.on("message", (msg) => {
        received.push(Buffer.from(msg));
      });
      await new Promise<void>((res, rej) => {
        udpServer.once("error", rej);
        udpServer.bind(0, "127.0.0.1", () => res());
      });
      const port = udpServer.address().port;

      const bridge = new VmcBridge({
        initialConfig: {
          mode: "vmc",
          vmcHost: "localhost", // pinned directly to 127.0.0.1
          vmcPort: port,
        },
      });
      activeClosers.push(() => bridge.close());

      // Opt-in enforcement: refused before enabling
      const beforeEnable = await bridge.sendFrame({ head: { yaw: 0.1, pitch: 0, roll: 0 } });
      expect(beforeEnable.ok).toBe(false);
      if (!beforeEnable.ok) expect(beforeEnable.code).toBe("DISABLED");
      expect(received).toHaveLength(0);

      await bridge.setEnabled(true);
      const frame: VmcAvatarFrame = {
        timestampSec: 42.25,
        head: { yaw: 0.3, pitch: -0.15, roll: 0.08 },
        neck: { yaw: 0.1, pitch: -0.05, roll: 0 },
        blink: 0.2,
        blinkLeft: 0.25,
        blinkRight: 0.15,
        visemes: { A: 0.8, I: 0.1, U: 0.0, E: 0.3, O: 0.5 },
        expressions: { Joy: 0.9 },
      };
      const sendRes = await bridge.sendFrame(frame);
      expect(sendRes.ok).toBe(true);
      if (sendRes.ok) {
        expect(sendRes.vmcSent).toBe(true);
        expect(sendRes.vmcBytes).toBeGreaterThan(0);
      }

      await waitForCount(() => received.length, 1);
      const decoded = decodeOscPacket(must(received[0], "first UDP packet")) as OscBundle;
      expect(decoded.kind).toBe("bundle");

      const messages = decoded.elements as OscMessage[];
      const bones = messages.filter((m) => m.address === "/VMC/Ext/Bone/Pos");
      expect(bones).toHaveLength(2);

      const headBone = must(
        bones.find((m) => (m.args[0] as { type: "s"; value: string }).value === "Head"),
        "Head bone message",
      );
      const neckBone = bones.find((m) => (m.args[0] as { type: "s"; value: string }).value === "Neck");
      expect(neckBone).toBeDefined();
      const expectedHeadQ = eulerToQuaternion(must(frame.head, "frame.head"));
      expect((headBone.args[4] as { type: "f"; value: number }).value).toBeCloseTo(expectedHeadQ.x, 5);
      expect((headBone.args[5] as { type: "f"; value: number }).value).toBeCloseTo(expectedHeadQ.y, 5);
      expect((headBone.args[6] as { type: "f"; value: number }).value).toBeCloseTo(expectedHeadQ.z, 5);
      expect((headBone.args[7] as { type: "f"; value: number }).value).toBeCloseTo(expectedHeadQ.w, 5);

      const blends = new Map(
        messages
          .filter((m) => m.address === "/VMC/Ext/Blend/Val")
          .map((m) => [
            (m.args[0] as { type: "s"; value: string }).value,
            (m.args[1] as { type: "f"; value: number }).value,
          ]),
      );
      expect(blends.get("Blink")).toBeCloseTo(0.2, 5);
      expect(blends.get("Blink_L")).toBeCloseTo(0.25, 5);
      expect(blends.get("Blink_R")).toBeCloseTo(0.15, 5);
      expect(blends.get("A")).toBeCloseTo(0.8, 5);
      expect(blends.get("I")).toBeCloseTo(0.1, 5);
      expect(blends.get("U")).toBeCloseTo(0.0, 5);
      expect(blends.get("E")).toBeCloseTo(0.3, 5);
      expect(blends.get("O")).toBeCloseTo(0.5, 5);
      expect(blends.get("Joy")).toBeCloseTo(0.9, 5);

      expect(messages.some((m) => m.address === "/VMC/Ext/Blend/Apply")).toBe(true);
      const timeMsg = must(
        messages.find((m) => m.address === "/VMC/Ext/T"),
        "/VMC/Ext/T message",
      );
      expect((timeMsg.args[0] as { type: "f"; value: number }).value).toBeCloseTo(42.25, 4);
    });

    it("authenticates and injects parameters over a real 127.0.0.1 VTube Studio WebSocket without leaking tokens", async () => {
      const secretToken = "vts-top-secret-token-778899";
      const vtsServer = await startMockLoopbackVtsServer({ issuedToken: secretToken });
      activeClosers.push(() => vtsServer.close());

      const bridge = new VmcBridge({
        initialConfig: {
          mode: "vts",
          vtsUrl: vtsServer.url,
          vtsPluginName: "Astra Navi Test",
          vtsPluginDeveloper: "Astra QA",
        },
      });
      activeClosers.push(() => bridge.close());

      await bridge.setEnabled(true);
      const connectedStatus = await bridge.connectVts();
      expect(connectedStatus.vtsTarget.connected).toBe(true);
      expect(connectedStatus.vtsTarget.authenticated).toBe(true);
      expect(connectedStatus.vtsTarget.hasAuthToken).toBe(true);
      expect(JSON.stringify(connectedStatus)).not.toContain(secretToken);

      expect(vtsServer.requests.map((r) => r.messageType)).toEqual([
        "AuthenticationTokenRequest",
        "AuthenticationRequest",
      ]);

      const frame: VmcAvatarFrame = {
        head: { yaw: Math.PI / 18, pitch: -Math.PI / 36, roll: Math.PI / 60 }, // 10°, -5°, 3°
        blinkLeft: 0.3,
        blinkRight: 0.7,
        visemes: { A: 0.85, I: 0.1, U: 0.0, E: 0.2, O: 0.4 },
      };
      const sendRes = await bridge.sendFrame(frame);
      expect(sendRes.ok).toBe(true);
      if (sendRes.ok) {
        expect(sendRes.vtsSent).toBe(true);
        expect(sendRes.vtsParametersInjected).toBe(buildVtsParameterValues(frame).length);
      }

      const injectReq = must(
        vtsServer.requests.find((r) => r.messageType === "InjectParameterDataRequest"),
        "InjectParameterDataRequest",
      );
      const paramList = injectReq.data["parameterValues"] as Array<{ id: string; value: number }>;
      const paramMap = new Map(paramList.map((p) => [p.id, p.value]));
      expect(paramMap.get("FaceAngleX")).toBeCloseTo(10, 3);
      expect(paramMap.get("FaceAngleY")).toBeCloseTo(-5, 3);
      expect(paramMap.get("FaceAngleZ")).toBeCloseTo(3, 3);
      expect(paramMap.get("EyeOpenLeft")).toBeCloseTo(0.7, 3);
      expect(paramMap.get("EyeOpenRight")).toBeCloseTo(0.3, 3);
      expect(paramMap.get("MouthOpen")).toBeCloseTo(0.85, 3);
      expect(paramMap.get("VoiceA")).toBeCloseTo(0.85, 3);
      expect(paramMap.get("VoiceI")).toBeCloseTo(0.1, 3);
      expect(paramMap.get("VoiceU")).toBeCloseTo(0.0, 3);
      expect(paramMap.get("VoiceE")).toBeCloseTo(0.2, 3);
      expect(paramMap.get("VoiceO")).toBeCloseTo(0.4, 3);
    });

    it("redacts VTube Studio auth tokens if the server echoes them in an error", async () => {
      const secretToken = "vts-echoed-secret-token-443322";
      const vtsServer = await startMockLoopbackVtsServer({
        issuedToken: secretToken,
        rejectAuthWithTokenEcho: true,
      });
      activeClosers.push(() => vtsServer.close());

      const bridge = new VmcBridge({
        initialConfig: {
          mode: "vts",
          vtsUrl: vtsServer.url,
          vtsAuthToken: secretToken,
        },
      });
      activeClosers.push(() => bridge.close());

      await bridge.setEnabled(true);
      let errMsg = "";
      try {
        await bridge.connectVts();
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }
      expect(errMsg).toContain("redacted-vts-token");
      expect(errMsg).not.toContain(secretToken);
      expect(bridge.getStatus().lastError ?? "").not.toContain(secretToken);
    });

    it("enforces handsOff hard stop: neutralizes pose, closes active UDP+WS handles, and requires explicit re-enable", async () => {
      const receivedUdp: Buffer[] = [];
      const udpServer = createSocket("udp4");
      activeClosers.push(
        () =>
          new Promise<void>((res) => {
            try {
              udpServer.close(() => res());
            } catch {
              res();
            }
          }),
      );
      udpServer.on("message", (msg) => receivedUdp.push(Buffer.from(msg)));
      await new Promise<void>((res, rej) => {
        udpServer.once("error", rej);
        udpServer.bind(0, "127.0.0.1", () => res());
      });
      const udpPort = udpServer.address().port;

      const vtsServer = await startMockLoopbackVtsServer();
      activeClosers.push(() => vtsServer.close());

      const bridge = new VmcBridge({
        initialConfig: {
          mode: "both",
          vmcHost: "127.0.0.1",
          vmcPort: udpPort,
          vtsUrl: vtsServer.url,
          sendNeutralOnStop: true,
        },
      });
      activeClosers.push(() => bridge.close());

      await bridge.setEnabled(true);
      await bridge.connectVts();

      const liveSend = await bridge.sendFrame({
        head: { yaw: 0.35, pitch: 0.2, roll: 0.1 },
        blink: 0.8,
        visemes: { A: 0.9 },
      });
      expect(liveSend.ok).toBe(true);
      await waitForCount(() => receivedUdp.length, 1);

      // Trigger handsOff hard stop
      const stopped = await bridge.setHandsOff(true);
      expect(stopped.handsOff).toBe(true);
      expect(stopped.enabled).toBe(false);
      expect(stopped.vmcTarget.active).toBe(false);
      expect(stopped.vtsTarget.connected).toBe(false);
      expect(stopped.vtsTarget.authenticated).toBe(false);

      // Neutralization packet emitted on both UDP and VTS before closing
      await waitForCount(() => receivedUdp.length, 2);
      const neutralPacket = decodeOscPacket(must(receivedUdp[1], "neutral UDP packet")) as OscBundle;
      const neutralHead = must(
        (neutralPacket.elements as OscMessage[]).find(
          (m) =>
            m.address === "/VMC/Ext/Bone/Pos" &&
            (m.args[0] as { type: "s"; value: string }).value === "Head",
        ),
        "neutral Head bone message",
      );
      expect((neutralHead.args[4] as { type: "f"; value: number }).value).toBeCloseTo(0, 5);
      expect((neutralHead.args[7] as { type: "f"; value: number }).value).toBeCloseTo(1, 5);

      const injectReqs = vtsServer.requests.filter(
        (r) => r.messageType === "InjectParameterDataRequest",
      );
      expect(injectReqs).toHaveLength(2);
      expect(must(injectReqs[1], "second inject request").data["faceFound"]).toBe(false);
      await waitForCount(() => vtsServer.disconnectCount, 1);

      // Subsequent sends & enables rejected while handsOff is active
      const rejectedSend = await bridge.sendFrame({ blink: 0.5 });
      expect(rejectedSend.ok).toBe(false);
      if (!rejectedSend.ok) expect(rejectedSend.code).toBe("HANDS_OFF");
      await expect(bridge.setEnabled(true)).rejects.toThrow(/handsOff/i);
      await expect(bridge.connectVts()).rejects.toThrow(/handsOff/i);

      // Clearing handsOff does NOT auto-resume emission until explicit setEnabled(true)
      const released = await bridge.setHandsOff(false);
      expect(released.handsOff).toBe(false);
      expect(released.enabled).toBe(false);
      const stillDisabled = await bridge.sendFrame({ blink: 0.5 });
      expect(stillDisabled.ok).toBe(false);
      if (!stillDisabled.ok) expect(stillDisabled.code).toBe("DISABLED");
    });
  });

  describe("registerVmcBridgeIpc lock, handsOff, and trusted-window guards", () => {
    it("is structurally compatible with Electron.IpcMain and enforces assertDataUnlocked + isHandsOff + fromTrustedWindow", async () => {
      // Compile-time verification that real Electron.IpcMain satisfies VmcBridgeIpcMainLike<IpcMainInvokeEvent>
      const verifyElectronCompatibility = (
        electronIpc: IpcMain,
        b: VmcBridge,
        trusted: (e: IpcMainInvokeEvent) => boolean,
      ) => {
        return registerVmcBridgeIpc(electronIpc, {
          bridge: b,
          fromTrustedWindow: trusted,
          assertDataUnlocked: () => {},
          isHandsOff: () => false,
        });
      };
      expect(typeof verifyElectronCompatibility).toBe("function");

      const handlers = new Map<string, (event: { trusted: boolean }, ...args: unknown[]) => unknown>();
      const fakeIpc: VmcBridgeIpcMainLike<{ trusted: boolean }> = {
        handle(channel, listener) {
          handlers.set(channel, listener);
        },
        removeHandler(channel) {
          handlers.delete(channel);
        },
      };

      const bridge = new VmcBridge();
      activeClosers.push(() => bridge.close());

      let dataLocked = false;
      let globalHandsOff = false;
      const unlockCalls: string[] = [];

      const reg = registerVmcBridgeIpc(fakeIpc, {
        bridge,
        fromTrustedWindow: (ev) => ev.trusted,
        assertDataUnlocked: (label) => {
          unlockCalls.push(label);
          if (dataLocked) {
            throw new Error(`Encrypted data is locked; unlock before ${label}.`);
          }
        },
        isHandsOff: () => globalHandsOff,
      });

      const trustedEv = { trusted: true };
      const untrustedEv = { trusted: false };
      const invoke = (ch: string, ev: { trusted: boolean }, ...args: unknown[]) =>
        must(handlers.get(ch), `IPC handler ${ch}`)(ev, ...args);

      // Untrusted origin refused everywhere
      await expect(invoke(VMC_BRIDGE_CHANNELS.status, untrustedEv)).rejects.toThrow(
        /Not allowed from here/i,
      );

      // Encrypted data lock refuses mutating IPC calls fail-closed
      dataLocked = true;
      await expect(
        invoke(VMC_BRIDGE_CHANNELS.configure, trustedEv, { vmcPort: 39540 }),
      ).rejects.toThrow(/locked/i);
      await expect(invoke(VMC_BRIDGE_CHANNELS.setEnabled, trustedEv, true)).rejects.toThrow(
        /locked/i,
      );
      await expect(
        invoke(VMC_BRIDGE_CHANNELS.sendFrame, trustedEv, { blink: 0.5 }),
      ).rejects.toThrow(/locked/i);
      await expect(invoke(VMC_BRIDGE_CHANNELS.connectVts, trustedEv)).rejects.toThrow(/locked/i);
      await expect(invoke(VMC_BRIDGE_CHANNELS.disconnect, trustedEv)).rejects.toThrow(/locked/i);
      await expect(invoke(VMC_BRIDGE_CHANNELS.setHandsOff, trustedEv, false)).rejects.toThrow(
        /locked/i,
      );
      // Emergency handsOff stop still works even when data is locked
      const emergencyStatus = await invoke(VMC_BRIDGE_CHANNELS.setHandsOff, trustedEv, true);
      expect((emergencyStatus as { handsOff: boolean }).handsOff).toBe(true);

      // Unlock data, clear bridge handsOff, enable bridge
      dataLocked = false;
      await invoke(VMC_BRIDGE_CHANNELS.setHandsOff, trustedEv, false);
      const enabledStatus = await invoke(VMC_BRIDGE_CHANNELS.setEnabled, trustedEv, true);
      expect((enabledStatus as { enabled: boolean }).enabled).toBe(true);

      // Flipping global handsOff blocks mutating IPC calls AND hard-stops the bridge
      globalHandsOff = true;
      await expect(
        invoke(VMC_BRIDGE_CHANNELS.sendFrame, trustedEv, { blink: 0.3 }),
      ).rejects.toThrow(/handsOff/i);
      expect(bridge.getStatus().handsOff).toBe(true);
      expect(bridge.getStatus().enabled).toBe(false);

      await expect(
        invoke(VMC_BRIDGE_CHANNELS.configure, trustedEv, { vmcPort: 39541 }),
      ).rejects.toThrow(/handsOff/i);
      await expect(invoke(VMC_BRIDGE_CHANNELS.setEnabled, trustedEv, true)).rejects.toThrow(
        /handsOff/i,
      );
      await expect(invoke(VMC_BRIDGE_CHANNELS.connectVts, trustedEv)).rejects.toThrow(/handsOff/i);
      await expect(invoke(VMC_BRIDGE_CHANNELS.setHandsOff, trustedEv, false)).rejects.toThrow(
        /handsOff/i,
      );

      expect(unlockCalls.length).toBeGreaterThan(5);
      reg.dispose();
      expect(handlers.size).toBe(0);
    });
  });
});
