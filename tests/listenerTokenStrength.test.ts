import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  estimateListenerTokenBits,
  generateListenerToken,
  listenerTokenWeakness,
  MIN_LISTENER_TOKEN_BITS,
} from "../src/core/listenerSecurity.ts";
import { LocalApiServer } from "../src/core/localApiServer.ts";
import { McpServer } from "../src/core/mcpServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

// Right, but weak: long enough to look like a token, too patterned to resist guessing.
const WEAK_TOKEN = "astra_tok_local_api_secret_1234567890";

describe("Listener token strength", () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    while (closers.length > 0) await closers.pop()?.();
  });

  it("passes every generated token and refuses short or patterned ones", () => {
    for (let i = 0; i < 2000; i += 1) {
      expect(listenerTokenWeakness(generateListenerToken())).toBeNull();
    }
    // 32 random bytes in hex, as `openssl rand -hex 32` makes them.
    expect(
      listenerTokenWeakness("0f3a9c2be71d4485a6c0e2f9b3d17a5c8e4f6b2a9d0c1e7f3b5a8c2d4e6f8a0b"),
    ).toBeNull();
    expect(listenerTokenWeakness("f13-token")).toMatch(/9 characters long.*at least 32/);
    expect(listenerTokenWeakness(`astra_tok_${"a".repeat(40)}`)).toMatch(/not random enough/);
    expect(listenerTokenWeakness("abcdefghijklmnopqrstuvwxyz0123456789")).toMatch(/not random/);
    expect(listenerTokenWeakness("password1234password1234password1234")).toMatch(/not random/);
    expect(listenerTokenWeakness(WEAK_TOKEN)).toMatch(/not random/);
    expect(estimateListenerTokenBits(WEAK_TOKEN)).toBeLessThan(MIN_LISTENER_TOKEN_BITS);
  });

  it("refuses a weak token from an address over its failed-sign-in budget, but not a strong or issued one (Local API)", async () => {
    const strong = generateListenerToken();
    const issued = generateListenerToken();
    let nowMs = 1_000_000;
    const api = new LocalApiServer({
      bearerToken: strong,
      // The failed-sign-in budget is twice this, and at least 60 a minute.
      rateLimitPerMinute: 10,
      rateLimitNow: () => nowMs,
      tokens: [
        { id: "weak", token: WEAK_TOKEN, scopes: ["read:health"] },
        { id: "client_editor", token: issued, scopes: ["read:health"] },
      ],
    });
    closers.push(() => api.stop());
    await api.start();
    const health = async (token: string): Promise<number> => {
      const res = await fetch(`${api.baseUrl}/v1/health`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      await res.arrayBuffer();
      return res.status;
    };

    // Under the budget the weak token works, like any configured token.
    expect(await health(WEAK_TOKEN)).toBe(200);
    // Guessing from this address uses the budget up.
    const guesses: number[] = [];
    for (let i = 0; i < 61; i += 1) guesses.push(await health(`astra_tok_guess_${i}`));
    expect(guesses[0]).toBe(401);
    expect(guesses.at(-1)).toBe(429);
    // Now guessing the weak token right gets the same 429 as guessing wrong...
    expect(await health(WEAK_TOKEN)).toBe(429);
    // ...while a strong token and an issued client token still get in.
    expect(await health(strong)).toBe(200);
    expect(await health(issued)).toBe(200);
    // Once the window passes, the weak token works again.
    nowMs += 61_000;
    expect(await health(WEAK_TOKEN)).toBe(200);
  });

  it("does the same on the MCP server", async () => {
    const strong = generateListenerToken();
    const mcp = new McpServer({
      transport: "http",
      host: "127.0.0.1",
      port: 0,
      bearerToken: strong,
      tokens: [{ id: "weak", token: WEAK_TOKEN }],
    });
    closers.push(() => mcp.stop());
    await mcp.start();
    let id = 0;
    const list = async (token: string): Promise<number> => {
      id += 1;
      const res = await fetch(mcp.baseUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list", params: {} }),
      });
      await res.arrayBuffer();
      return res.status;
    };
    expect(await list(WEAK_TOKEN)).toBe(200);
    let limited = 0;
    for (let i = 0; i < 260; i += 1) {
      if ((await list(`astra_tok_mcp_guess_${i}`)) === 429) limited += 1;
    }
    expect(limited).toBeGreaterThan(0);
    expect(await list(WEAK_TOKEN)).toBe(429);
    expect(await list(strong)).toBe(200);
  });

  it("does not start a listener whose configured token is weak, says why, and starts the others", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-weak-listener-token-"));
    closers.push(() => rm(dir, { recursive: true, force: true }));
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    closers.push(() => daemon.stop());
    const cfg = daemon.getConfigStore();
    // A token typed into config.json by hand, next to a generated one.
    await cfg.update({
      listeners: {
        ...cfg.value.listeners,
        localApi: {
          ...cfg.value.listeners.localApi,
          enabled: true,
          port: 0,
          bearerToken: "f13-token",
        },
        mcpServer: {
          ...cfg.value.listeners.mcpServer,
          enabled: true,
          transport: "http",
          port: 0,
          bearerToken: generateListenerToken(),
        },
      },
    });
    await daemon.syncListenersFromConfig().catch(() => undefined);
    let status = daemon.getListenersStatus();
    expect(status.localApi.running).toBe(false);
    expect(status.localApi.error).toBe(
      "The Local API was not started: its token is too weak to guard it (it is 9 characters long, and a token needs at least 32). Generate a new token in Settings → Add-ons & connections → Local & LAN Listeners.",
    );
    expect(status.mcpServer.running).toBe(true);

    // A patterned token of the right length is refused too; a generated one starts it.
    await cfg.update({
      listeners: {
        ...cfg.value.listeners,
        localApi: { ...cfg.value.listeners.localApi, bearerToken: WEAK_TOKEN },
      },
    });
    await daemon.syncListenersFromConfig().catch(() => undefined);
    status = daemon.getListenersStatus();
    expect(status.localApi.running).toBe(false);
    expect(status.localApi.error).toMatch(/too weak to guard it \(it is not random enough:/);
    await cfg.update({
      listeners: {
        ...cfg.value.listeners,
        localApi: { ...cfg.value.listeners.localApi, bearerToken: generateListenerToken() },
      },
    });
    await daemon.syncListenersFromConfig();
    status = daemon.getListenersStatus();
    expect(status.localApi.running).toBe(true);
    expect(status.localApi.error).toBeNull();
  }, 60_000);

  it("keeps the MCP server and the Wyoming bridge off with a weak configured token, and says why", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-weak-mcp-wyoming-token-"));
    closers.push(() => rm(dir, { recursive: true, force: true }));
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    closers.push(() => daemon.stop());
    const cfg = daemon.getConfigStore();
    const configure = async (mcpToken: string, wyomingToken: string): Promise<void> => {
      await cfg.update({
        listeners: {
          ...cfg.value.listeners,
          mcpServer: {
            ...cfg.value.listeners.mcpServer,
            enabled: true,
            transport: "http",
            host: "127.0.0.1",
            port: 0,
            bearerToken: mcpToken,
          },
          wyoming: {
            ...cfg.value.listeners.wyoming,
            enabled: true,
            lanOptIn: false,
            host: "127.0.0.1",
            port: 0,
            authToken: wyomingToken,
          },
        },
      });
      await daemon.syncListenersFromConfig().catch(() => undefined);
    };

    // Too short for either.
    await configure("mcp-token-1", "wyoming-token-1");
    let status = daemon.getListenersStatus();
    expect(status.mcpServer.running).toBe(false);
    expect(status.mcpServer.error).toBe(
      "The MCP server was not started: its token is too weak to guard it (it is 11 characters long, and a token needs at least 32). Generate a new token in Settings → Add-ons & connections → Local & LAN Listeners.",
    );
    expect(status.wyoming.running).toBe(false);
    expect(status.wyoming.error).toBe(
      "The Wyoming bridge was not started: its token is too weak to guard it (it is 15 characters long, and a token needs at least 32). Generate a new token in Settings → Add-ons & connections → Local & LAN Listeners.",
    );

    // Long enough, but patterned.
    await configure(WEAK_TOKEN, `astra_tok_${"w".repeat(40)}`);
    status = daemon.getListenersStatus();
    expect(status.mcpServer.running).toBe(false);
    expect(status.mcpServer.error).toMatch(/^The MCP server was not started: .*not random enough/);
    expect(status.wyoming.running).toBe(false);
    expect(status.wyoming.error).toMatch(
      /^The Wyoming bridge was not started: .*not random enough/,
    );

    // Generated tokens start both.
    await configure(generateListenerToken(), generateListenerToken());
    status = daemon.getListenersStatus();
    expect(status.mcpServer.running).toBe(true);
    expect(status.mcpServer.error).toBeNull();
    expect(status.wyoming.running).toBe(true);
    expect(status.wyoming.error).toBeNull();
  }, 60_000);
});
