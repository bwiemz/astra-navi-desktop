import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { A2aTransport } from "../src/core/a2aTransport.ts";
import { LocalApiServer } from "../src/core/localApiServer.ts";
import { McpServer } from "../src/core/mcpServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { WyomingBridgeServer } from "../plugins/home-assistant-mqtt/wyoming.ts";

describe("Listener Constructor Host Guards & Daemon Opt-In Lifecycle (F13a)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces loopback-only in LocalApiServer and McpServer constructors and start()", () => {
    expect(() => new LocalApiServer({ bearerToken: "tok", host: "0.0.0.0" })).toThrow(/loopback/i);
    expect(() => new LocalApiServer({ bearerToken: "tok", host: "192.168.1.10" })).toThrow(
      /loopback/i,
    );
    expect(() => new McpServer({ bearerToken: "tok", host: "::" })).toThrow(/loopback/i);
    expect(() => new McpServer({ bearerToken: "tok", host: "10.0.0.2" })).toThrow(/loopback/i);

    const okLocal = new LocalApiServer({ bearerToken: "tok", host: "[::1]" });
    expect(okLocal.baseUrl).toBe("");
  });

  it("enforces lanOptIn and rejects public/unspecified bind hosts on A2aTransport and WyomingBridgeServer", () => {
    const kp = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    // LAN bind fails closed unless lanOptIn === true
    expect(
      () =>
        new A2aTransport({
          nodeId: "n1",
          host: "192.168.1.40",
          privateKeyPem: kp.privateKey,
          publicKeyPem: kp.publicKey,
        }),
    ).toThrow(/lanOptIn/i);

    // Public/unspecified rejected even with lanOptIn
    expect(
      () =>
        new A2aTransport({
          nodeId: "n1",
          host: "0.0.0.0",
          lanOptIn: true,
          privateKeyPem: kp.privateKey,
          publicKeyPem: kp.publicKey,
        }),
    ).toThrow();
    expect(
      () =>
        new A2aTransport({
          nodeId: "n1",
          host: "8.8.8.8",
          lanOptIn: true,
          privateKeyPem: kp.privateKey,
          publicKeyPem: kp.publicKey,
        }),
    ).toThrow();

    // Private LAN succeeds when lanOptIn === true
    expect(
      () =>
        new A2aTransport({
          nodeId: "n1",
          host: "192.168.1.40",
          lanOptIn: true,
          privateKeyPem: kp.privateKey,
          publicKeyPem: kp.publicKey,
        }),
    ).not.toThrow();

    // WyomingBridgeServer LAN bind fails closed unless lanOptIn === true
    expect(() => new WyomingBridgeServer({ host: "192.168.1.50" })).toThrow(/lanOptIn/i);
    expect(() => new WyomingBridgeServer({ host: "0.0.0.0", lanOptIn: true })).toThrow();
    expect(() => new WyomingBridgeServer({ host: "8.8.8.8", lanOptIn: true })).toThrow();
    expect(() => new WyomingBridgeServer({ host: "192.168.1.50", lanOptIn: true })).not.toThrow();
  });

  it("starts zero listeners on default daemon boot and dynamically starts/stops opt-in listeners via syncListenersFromConfig()", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-daemon-listeners-"));
    tempDirs.push(dir);

    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      const initial = daemon.getListenersStatus();
      expect(initial.localApi.running).toBe(false);
      expect(initial.mcpServer.running).toBe(false);
      expect(initial.a2a.running).toBe(false);
      expect(initial.wyoming.running).toBe(false);

      // Fail closed if enabled without an explicit token
      await daemon.getConfigStore().update({
        listeners: {
          ...daemon.getConfigStore().value.listeners,
          localApi: {
            ...daemon.getConfigStore().value.listeners.localApi,
            enabled: true,
            port: 0,
            bearerToken: "",
          },
        },
      });
      await expect(daemon.syncListenersFromConfig()).rejects.toThrow(/token/i);
      expect(daemon.getListenersStatus().localApi.running).toBe(false);

      // Enable all four listeners on loopback ephemeral ports with explicit tokens
      await daemon.getConfigStore().update({
        listeners: {
          localApi: {
            enabled: true,
            host: "127.0.0.1",
            port: 0,
            bearerToken: "astra_tok_local_api_secret_1234567890",
            allowedNamespaces: [""],
            allowedVisibilities: ["public", "shared"],
          },
          mcpServer: {
            enabled: true,
            transport: "http",
            host: "127.0.0.1",
            port: 0,
            bearerToken: "astra_tok_mcp_secret_1234567890",
          },
          a2a: {
            enabled: true,
            lanOptIn: false,
            host: "127.0.0.1",
            port: 0,
            bearerToken: "astra_tok_a2a_secret_1234567890",
            allowPublicRelay: false,
          },
          wyoming: {
            enabled: true,
            lanOptIn: false,
            host: "127.0.0.1",
            port: 0,
            authToken: "astra_tok_wyoming_secret_1234567890",
          },
        },
      });
      await daemon.syncListenersFromConfig();

      const started = daemon.getListenersStatus();
      expect(started.localApi.running).toBe(true);
      expect(started.localApi.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(started.mcpServer.running).toBe(true);
      expect(started.mcpServer.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(started.a2a.running).toBe(true);
      expect(started.a2a.baseUrl).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);
      expect(started.wyoming.running).toBe(true);
      expect(started.wyoming.baseUrl).toMatch(/^wyoming:\/\/127\.0\.0\.1:\d+$/);

      // Disable all listeners cleanly via hot reload
      await daemon.getConfigStore().update({
        listeners: {
          ...daemon.getConfigStore().value.listeners,
          localApi: { ...daemon.getConfigStore().value.listeners.localApi, enabled: false },
          mcpServer: { ...daemon.getConfigStore().value.listeners.mcpServer, enabled: false },
          a2a: { ...daemon.getConfigStore().value.listeners.a2a, enabled: false },
          wyoming: { ...daemon.getConfigStore().value.listeners.wyoming, enabled: false },
        },
      });
      await daemon.syncListenersFromConfig();
      const stopped = daemon.getListenersStatus();
      expect(stopped.localApi.running).toBe(false);
      expect(stopped.mcpServer.running).toBe(false);
      expect(stopped.a2a.running).toBe(false);
      expect(stopped.wyoming.running).toBe(false);
    } finally {
      await daemon.stop();
    }
  });

  it("reflects sibling mcpServer and a2a status dynamically on LocalApiServer when enabled after localApi", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-daemon-sibling-refs-"));
    tempDirs.push(dir);

    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      const apiToken = "astra_tok_local_api_sibling_1234567890";
      await daemon.getConfigStore().update({
        listeners: {
          ...daemon.getConfigStore().value.listeners,
          localApi: {
            enabled: true,
            host: "127.0.0.1",
            port: 0,
            bearerToken: apiToken,
            allowedNamespaces: [""],
            allowedVisibilities: ["public", "shared"],
          },
        },
      });
      await daemon.syncListenersFromConfig();

      const apiUrl = daemon.getListenersStatus().localApi.baseUrl;
      expect(apiUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      const mcpBefore = (await (
        await fetch(`${apiUrl}/v1/mcp`, {
          headers: { Authorization: `Bearer ${apiToken}` },
        })
      ).json()) as { outboundServer: unknown };
      expect(mcpBefore.outboundServer).toBeNull();

      const a2aBefore = (await (
        await fetch(`${apiUrl}/v1/a2a`, {
          headers: { Authorization: `Bearer ${apiToken}` },
        })
      ).json()) as { transport: unknown };
      expect(a2aBefore.transport).toBeNull();

      // Enable mcpServer and a2a without modifying localApi config
      await daemon.getConfigStore().update({
        listeners: {
          ...daemon.getConfigStore().value.listeners,
          mcpServer: {
            enabled: true,
            transport: "http",
            host: "127.0.0.1",
            port: 0,
            bearerToken: "astra_tok_mcp_sibling_1234567890",
          },
          a2a: {
            enabled: true,
            lanOptIn: false,
            host: "127.0.0.1",
            port: 0,
            bearerToken: "astra_tok_a2a_sibling_1234567890",
            allowPublicRelay: false,
          },
        },
      });
      await daemon.syncListenersFromConfig();

      const mcpAfter = (await (
        await fetch(`${apiUrl}/v1/mcp`, {
          headers: { Authorization: `Bearer ${apiToken}` },
        })
      ).json()) as { outboundServer: { running: boolean; baseUrl: string | null } | null };
      expect(mcpAfter.outboundServer?.running).toBe(true);
      expect(mcpAfter.outboundServer?.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      const a2aAfter = (await (
        await fetch(`${apiUrl}/v1/a2a`, {
          headers: { Authorization: `Bearer ${apiToken}` },
        })
      ).json()) as { transport: { nodeId: string; url: string | null } | null };
      expect(a2aAfter.transport?.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);
    } finally {
      await daemon.stop();
    }
  });
});
