import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalEventBus } from "../src/core/eventBus.ts";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  WyomingBridgeServer,
  WyomingFrameParser,
  WyomingTcpClient,
} from "../plugins/home-assistant-mqtt/wyoming.ts";

const closers: (() => Promise<void>)[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("WyomingBridgeServer & WyomingTcpClient Security Hardening (F14c)", () => {
  it("fails closed without auth credentials and enforces loopback/LAN bind + remote IP policies", () => {
    expect(() => new WyomingBridgeServer({ host: "127.0.0.1" })).toThrow(/authToken/i);
    expect(() => new WyomingBridgeServer({ host: "127.0.0.1", authToken: "   " })).toThrow(/authToken/i);
    expect(() => new WyomingBridgeServer({ host: "192.168.1.25", authToken: "tok" })).toThrow(/lanOptIn/i);
    expect(() => new WyomingBridgeServer({ host: "0.0.0.0", lanOptIn: true, authToken: "tok" })).toThrow();
    expect(() => new WyomingBridgeServer({ host: "169.254.169.254", lanOptIn: true, authToken: "tok" })).toThrow();
    expect(() => new WyomingBridgeServer({ host: "8.8.8.8", lanOptIn: true, authToken: "tok" })).toThrow();

    const loopbackOnly = new WyomingBridgeServer({ host: "127.0.0.1", authToken: "tok-loop" });
    expect(loopbackOnly.isRemoteAddressAllowed("127.0.0.1")).toBe(true);
    expect(loopbackOnly.isRemoteAddressAllowed("::ffff:127.0.0.1")).toBe(true);
    expect(loopbackOnly.isRemoteAddressAllowed("::1")).toBe(true);
    expect(loopbackOnly.isRemoteAddressAllowed("192.168.1.20")).toBe(false);
    expect(loopbackOnly.isRemoteAddressAllowed("8.8.8.8")).toBe(false);
    expect(loopbackOnly.isRemoteAddressAllowed(undefined)).toBe(false);

    const lanEnabled = new WyomingBridgeServer({
      host: "127.0.0.1",
      lanOptIn: true,
      psk: "psk-lan-secret",
    });
    expect(lanEnabled.isRemoteAddressAllowed("127.0.0.1")).toBe(true);
    expect(lanEnabled.isRemoteAddressAllowed("192.168.1.20")).toBe(true);
    expect(lanEnabled.isRemoteAddressAllowed("10.0.0.5")).toBe(true);
    expect(lanEnabled.isRemoteAddressAllowed("8.8.8.8")).toBe(false);
    expect(lanEnabled.isRemoteAddressAllowed("169.254.169.254")).toBe(false);
    expect(lanEnabled.isRemoteAddressAllowed("0.0.0.0")).toBe(false);
  });

  it("rejects unauthenticated or wrong-token frames without emitting bus events or echoing secrets, and accepts valid auth", async () => {
    const bus = new LocalEventBus({ enabled: true });
    const busEvents: { topic: string; payload: unknown }[] = [];
    bus.subscribe({
      id: "wyoming-sec-watch",
      source: "mqtt",
      topicPattern: "wyoming/*",
      handler: (ev) => busEvents.push({ topic: ev.topic, payload: ev.payload }),
    });

    const satEvents: string[] = [];
    let transcribeCalls = 0;
    let synthCalls = 0;
    const validToken = "astra_tok_wyoming_valid_secret_1234";
    const badGuess = "wrong_secret_should_never_echo_9999";

    const srv = new WyomingBridgeServer({
      host: "127.0.0.1",
      port: 0,
      authToken: validToken,
      bus,
      onSatelliteEvent: (ev) => satEvents.push(ev.type),
      onTranscribe: async () => {
        transcribeCalls += 1;
        return { text: "ok" };
      },
      onSynthesize: async () => {
        synthCalls += 1;
        return { audioPcm: Buffer.from([1, 2, 3, 4]), format: { rate: 24_000, width: 2, channels: 1 } };
      },
    });
    closers.push(() => srv.stop());
    const addr = await srv.start();

    // 1. Unauthenticated describe/ping/transcribe/synthesize all fail closed with unauthorized
    for (const op of [
      () => ({ type: "describe" }),
      () => ({ type: "ping" }),
      () => ({ type: "transcribe" }),
      () => ({ type: "audio-start", data: { rate: 16_000, width: 2, channels: 1 } }),
      () => ({ type: "synthesize", data: { text: "hello" } }),
    ]) {
      const c = new WyomingTcpClient("127.0.0.1", addr.port);
      await c.connect();
      c.send(op());
      const reply = await c.nextEvent();
      expect(reply.type).toBe("error");
      expect(reply.data?.["code"]).toBe("unauthorized");
      await c.close();
    }

    // 2. Wrong auth token fails with unauthorized and never echoes the wrong guess
    const badClient = new WyomingTcpClient("127.0.0.1", addr.port);
    await badClient.connect();
    badClient.send({ type: "auth", data: { token: badGuess } });
    const badReply = await badClient.nextEvent();
    expect(badReply.type).toBe("error");
    expect(badReply.data?.["code"]).toBe("unauthorized");
    expect(JSON.stringify(badReply)).not.toContain(badGuess);
    expect(JSON.stringify(badReply)).not.toContain(validToken);
    await badClient.close();

    expect(busEvents).toHaveLength(0);
    expect(satEvents).toHaveLength(0);
    expect(transcribeCalls).toBe(0);
    expect(synthCalls).toBe(0);

    // 3. Valid auth succeeds and never emits the auth frame/secret onto LocalEventBus or onSatelliteEvent
    const goodClient = new WyomingTcpClient("127.0.0.1", addr.port, { authToken: validToken });
    await goodClient.connect();
    const info = await goodClient.describe();
    expect(info.type).toBe("info");
    const tts = await goodClient.synthesize("hi");
    expect(tts.audioPcm.equals(Buffer.from([1, 2, 3, 4]))).toBe(true);
    await goodClient.close();

    expect(satEvents).not.toContain("auth");
    expect(satEvents).toContain("describe");
    expect(JSON.stringify(busEvents)).not.toContain(validToken);
    expect(JSON.stringify(busEvents)).not.toContain(badGuess);
  });

  it("enforces parser bounds, response-size caps, and client receive caps", async () => {
    // 1. Parser bounds: long type, combined inline+trailing data > 64KB, buffer cap
    const parser = new WyomingFrameParser();
    expect(() =>
      parser.push(Buffer.from(`${JSON.stringify({ type: "x".repeat(65) })}\n`, "utf8")),
    ).toThrow(/type/i);

    parser.reset();
    const inlineBig = "a".repeat(40_000);
    const trailingBig = JSON.stringify({ extra: "b".repeat(30_000) });
    const combinedBuf = Buffer.concat([
      Buffer.from(`${JSON.stringify({ type: "ping", data: { pad: inlineBig }, data_length: Buffer.byteLength(trailingBig) })}\n`),
      Buffer.from(trailingBig),
    ]);
    expect(() => parser.push(combinedBuf)).toThrow(/exceeded maximum/i);

    parser.reset();
    expect(() => parser.push(Buffer.alloc(3 * 1024 * 1024, 0x41))).toThrow(/buffer exceeded/i);

    // 2. Server response caps for onSynthesize and onTranscribe + client maxResponseAudioBytes cap
    const token = "astra_tok_wyoming_caps_1234";
    const srv = new WyomingBridgeServer({
      host: "127.0.0.1",
      port: 0,
      authToken: token,
      maxTtsAudioBytes: 2048,
      maxTranscriptBytes: 512,
      onTranscribe: async () => ({ text: "z".repeat(600) }),
      onSynthesize: async (text) => ({
        audioPcm: Buffer.alloc(text === "oversized" ? 4096 : 1500, 0x11),
        format: { rate: 24_000, width: 2, channels: 1 },
      }),
    });
    closers.push(() => srv.stop());
    const addr = await srv.start();

    const client = new WyomingTcpClient("127.0.0.1", addr.port, {
      authToken: token,
      maxResponseAudioBytes: 1024,
    });
    await client.connect();

    const txRes = await client.transcribe(Buffer.alloc(64));
    expect(txRes.type).toBe("error");
    expect(txRes.data?.["code"]).toBe("response_too_large");

    await expect(client.synthesize("oversized")).rejects.toThrow(/exceeded maximum response size/i);
    await expect(client.synthesize("ok")).rejects.toThrow(/maximum allowed bytes/i);
    await client.close();
  });

  it("enforces auth timeout, idle timeout, handler timeout, connection limits, and rate limits", async () => {
    const token = "astra_tok_wyoming_limits_1234";
    let nowMs = 10_000;
    const srv = new WyomingBridgeServer({
      host: "127.0.0.1",
      port: 0,
      authToken: token,
      authTimeoutMs: 120,
      idleTimeoutMs: 250,
      requestTimeoutMs: 120,
      maxConnections: 2,
      maxConnectionsPerIp: 2,
      rateLimitPerMinute: 3,
      rateLimitNow: () => nowMs,
      onTranscribe: async () => {
        await new Promise((r) => setTimeout(r, 400));
        return { text: "late" };
      },
    });
    closers.push(() => srv.stop());
    const addr = await srv.start();

    // 1. Auth timeout disconnects unauthenticated silent client
    const silent = new WyomingTcpClient("127.0.0.1", addr.port);
    await silent.connect();
    const timeoutEv = await silent.nextEvent(1500);
    expect(timeoutEv.type).toBe("error");
    expect(timeoutEv.data?.["code"]).toBe("auth_timeout");
    await silent.close();

    // 2. Request timeout on slow handler
    const slowClient = new WyomingTcpClient("127.0.0.1", addr.port, { authToken: token });
    await slowClient.connect();
    const slowRes = await slowClient.transcribe(Buffer.alloc(32));
    expect(slowRes.type).toBe("error");
    expect(slowRes.data?.["code"]).toBe("request_timeout");
    await slowClient.close();

    // 3. Per-client rate limiting
    nowMs += 61_000;
    const floodClient = new WyomingTcpClient("127.0.0.1", addr.port, { authToken: token });
    await floodClient.connect();
    for (let i = 0; i < 3; i += 1) {
      floodClient.send({ type: "ping", data: { text: String(i) } });
      const pong = await floodClient.nextEvent();
      expect(pong.type).toBe("pong");
    }
    floodClient.send({ type: "ping", data: { text: "over-limit" } });
    const rateEv = await floodClient.nextEvent();
    expect(rateEv.type).toBe("error");
    expect(rateEv.data?.["code"]).toBe("rate_limited");
    await floodClient.close();

    // 4. Connection cap (maxConnections: 2) rejects 3rd simultaneous socket
    nowMs += 61_000;
    const c1 = new WyomingTcpClient("127.0.0.1", addr.port, { authToken: token });
    const c2 = new WyomingTcpClient("127.0.0.1", addr.port, { authToken: token });
    await c1.connect();
    await c2.connect();
    const c3 = new WyomingTcpClient("127.0.0.1", addr.port, { authToken: token });
    await expect(c3.connect(800)).rejects.toThrow();
    await c1.close();
    await c2.close();
    await c3.close();

    // 5. Idle timeout closes silent authenticated socket promptly
    const idleClient = new WyomingTcpClient("127.0.0.1", addr.port, { authToken: token });
    await idleClient.connect();
    await new Promise((r) => setTimeout(r, 380));
    await expect(idleClient.describe()).rejects.toThrow();
    await idleClient.close();
  });

  it("forwards authToken through AstraDaemon.syncListenersFromConfig() and rejects unauthenticated clients", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-daemon-wyoming-auth-"));
    tempDirs.push(dir);

    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      const token = generateListenerToken();
      await daemon.getConfigStore().update({
        listeners: {
          ...daemon.getConfigStore().value.listeners,
          wyoming: {
            enabled: true,
            lanOptIn: false,
            host: "127.0.0.1",
            port: 0,
            authToken: token,
          },
        },
      });
      await daemon.syncListenersFromConfig();

      const status = daemon.getListenersStatus().wyoming;
      expect(status.running).toBe(true);
      expect(status.baseUrl).toMatch(/^wyoming:\/\/127\.0\.0\.1:\d+$/);

      const unauth = new WyomingTcpClient("127.0.0.1", status.port);
      await unauth.connect();
      const unauthReply = await unauth.describe();
      expect(unauthReply.type).toBe("error");
      expect(unauthReply.data?.["code"]).toBe("unauthorized");
      await unauth.close();

      const authClient = new WyomingTcpClient("127.0.0.1", status.port, { authToken: token });
      await authClient.connect();
      const info = await authClient.describe();
      expect(info.type).toBe("info");
      await authClient.close();
    } finally {
      await daemon.stop();
    }
  });

  it("does not leak sockets/IPs on connection rate limit and force-closes half-open rejected sockets", async () => {
    const token = "astra_tok_wyoming_rate_leak_1234";
    let nowMs = 100_000;
    const srv = new WyomingBridgeServer({
      host: "127.0.0.1",
      port: 0,
      authToken: token,
      authTimeoutMs: 80,
      idleTimeoutMs: 5_000,
      maxConnections: 16,
      maxConnectionsPerIp: 4,
      rateLimitPerMinute: 2,
      rateLimitNow: () => nowMs,
    });
    closers.push(() => srv.stop());
    const addr = await srv.start();

    // 1. Exhaust preAuthLimiter (limit = max(rateLimitPerMinute, 30) = 30; each auth connect consumes 2 tokens)
    for (let i = 0; i < 15; i += 1) {
      const c = new WyomingTcpClient("127.0.0.1", addr.port, { authToken: token });
      await c.connect();
      await c.close();
    }

    // 2. Trigger 5 rate-limited connections (>= maxConnectionsPerIp=4)
    for (let i = 0; i < 5; i += 1) {
      const limited = new WyomingTcpClient("127.0.0.1", addr.port);
      await limited.connect(1000);
      const reply = await limited.nextEvent(1000);
      expect(reply.type).toBe("error");
      expect(reply.data?.["code"]).toBe("rate_limited");
      await limited.close();
    }

    // Ensure no leaked socket or IP tracking remains
    await new Promise((r) => setTimeout(r, 30));
    const internals = srv as unknown as {
      sockets: Set<unknown>;
      socketIps: Map<unknown, string>;
    };
    expect(internals.sockets.size).toBe(0);
    expect(internals.socketIps.size).toBe(0);

    // 3. Advance past the 60s window and verify a legitimate authenticated client succeeds
    nowMs += 61_000;
    const recovered = new WyomingTcpClient("127.0.0.1", addr.port, { authToken: token });
    await recovered.connect(1000);
    const info = await recovered.describe();
    expect(info.type).toBe("info");
    await recovered.close();

    // 4. Malicious half-open sockets that read the error/FIN and refuse to close their write half
    // after unauthorized or auth_timeout must be force-destroyed well before idleTimeoutMs (5000ms)
    // so connection slots (maxConnections=16, maxConnectionsPerIp=4) cannot be pinned.
    const halfOpenSockets: ReturnType<typeof createConnection>[] = [];
    const openHalfOpen = (sendInitial?: string): Promise<void> =>
      new Promise((resolveOpen) => {
        const sock = createConnection({ host: "127.0.0.1", port: addr.port, allowHalfOpen: true }, () => {
          if (sendInitial) sock.write(sendInitial);
          resolveOpen();
        });
        sock.on("data", () => undefined);
        sock.on("error", () => undefined);
        halfOpenSockets.push(sock);
      });

    try {
      for (let i = 0; i < 4; i += 1) {
        await openHalfOpen(i < 2 ? `${JSON.stringify({ type: "describe" })}\n` : undefined);
      }

      // Wait past authTimeoutMs (80ms) + 250ms force-destroy fallback, still far below idleTimeoutMs (5000ms)
      await new Promise((r) => setTimeout(r, 450));
      expect(internals.sockets.size).toBe(0);
      expect(internals.socketIps.size).toBe(0);

      const afterHalfOpen = new WyomingTcpClient("127.0.0.1", addr.port, { authToken: token });
      await afterHalfOpen.connect(1000);
      expect((await afterHalfOpen.describe()).type).toBe("info");
      await afterHalfOpen.close();
    } finally {
      for (const s of halfOpenSockets) {
        s.destroy();
      }
    }
  });
});
