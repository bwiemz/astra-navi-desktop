import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WyomingTcpClient } from "../plugins/home-assistant-mqtt/wyoming.ts";
import { LISTENER_CLIENTS_FILE } from "../src/core/listenerClientTokens.ts";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { topLevelFilesHolding } from "./helpers/sealedConfig.ts";

const API_TOKEN = generateListenerToken();
const MCP_TOKEN = generateListenerToken();
const WYOMING_TOKEN = generateListenerToken();

interface Issued {
  client: { id: string; label: string };
  token: string;
}

function rpc(daemon: AstraDaemon, method: string) {
  const handler = daemon.getRegisteredRpcHandler(method);
  if (!handler) throw new Error(`Missing RPC ${method}`);
  return async (params: Record<string, unknown>): Promise<unknown> =>
    handler(params, { emitEvent: () => undefined });
}

describe("Per-client listener tokens: one busy client cannot use up another's budget", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("gives each issued client its own rate budget on the Local API, and its own token on MCP and Wyoming", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-per-client-tokens-"));
    dirs.push(dir);
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      const cfg = daemon.getConfigStore();
      await cfg.update({
        listeners: {
          ...cfg.value.listeners,
          localApi: {
            ...cfg.value.listeners.localApi,
            enabled: true,
            port: 0,
            bearerToken: API_TOKEN,
          },
          mcpServer: {
            ...cfg.value.listeners.mcpServer,
            enabled: true,
            transport: "http",
            port: 0,
            bearerToken: MCP_TOKEN,
          },
          wyoming: {
            ...cfg.value.listeners.wyoming,
            enabled: true,
            port: 0,
            authToken: WYOMING_TOKEN,
          },
        },
      });
      await daemon.syncListenersFromConfig();

      const issue = async (listener: string, label: string): Promise<Issued> =>
        (await rpc(daemon, "ecosystem.listeners.clients.issue")({ listener, label })) as Issued;
      const busy = await issue("localApi", "Busy script");
      const editor = await issue("localApi", "Editor plugin");
      const mcpClient = await issue("mcpServer", "Notes app");
      const satellite = await issue("wyoming", "Kitchen satellite");
      expect(busy.token).not.toBe(editor.token);
      const listed = (await rpc(
        daemon,
        "ecosystem.listeners.clients.list",
      )({
        listener: "localApi",
      })) as { clients: Record<string, unknown>[] };
      expect(listed.clients.map((c) => c["label"])).toEqual(["Busy script", "Editor plugin"]);
      expect(JSON.stringify(listed)).not.toContain(busy.token);

      // Sealed, never in plain text.
      const sealed = await readFile(join(dir, LISTENER_CLIENTS_FILE), "utf8");
      for (const { token } of [busy, editor, mcpClient, satellite]) {
        expect(sealed).not.toContain(token);
        // Not in her settings either (sealed whole, with no config.json), nor any other file.
        expect(topLevelFilesHolding(dir, token)).toEqual([]);
      }
      expect(existsSync(join(dir, "config.json"))).toBe(false);

      const apiUrl = daemon.getListenersStatus().localApi.baseUrl;
      if (!apiUrl) throw new Error("Local API did not start");
      const get = async (token: string): Promise<number> => {
        const res = await fetch(`${apiUrl}/v1/memory`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        await res.arrayBuffer();
        return res.status;
      };

      // The busy client sends far past its own budget (and past the per-address one).
      let busyLimited = 0;
      for (let i = 0; i < 300; i += 1) {
        if ((await get(busy.token)) === 429) busyLimited += 1;
      }
      expect(busyLimited).toBeGreaterThan(0);
      // Everyone else on the same address is untouched.
      expect(await get(editor.token)).toBe(200);
      expect(await get(API_TOKEN)).toBe(200);

      // Failed sign-ins still run out the per-address budget, so guessing stays limited.
      let guessesLimited = 0;
      for (let i = 0; i < 300; i += 1) {
        if ((await get(`astra_tok_wrong_guess_${i}_padding_xx`)) === 429) guessesLimited += 1;
      }
      expect(guessesLimited).toBeGreaterThan(0);
      // ...but the guessing cannot lock out a client that holds a token on that address.
      expect(await get(`astra_tok_wrong_guess_after_padding_xx`)).toBe(429);
      expect(await get(editor.token)).toBe(200);

      // MCP: the main token's client floods; the issued client still gets in.
      const mcpUrl = daemon.getListenersStatus().mcpServer.baseUrl;
      if (!mcpUrl) throw new Error("MCP server did not start");
      const mcpList = async (token: string, id: number): Promise<number> => {
        const res = await fetch(mcpUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list", params: {} }),
        });
        await res.arrayBuffer();
        return res.status;
      };
      let mcpLimited = 0;
      for (let i = 0; i < 260; i += 1) {
        if ((await mcpList(MCP_TOKEN, i)) === 429) mcpLimited += 1;
      }
      expect(mcpLimited).toBeGreaterThan(0);
      expect(await mcpList(mcpClient.token, 1000)).toBe(200);
      // Guessing on MCP runs out the per-address budget, and the client still gets in.
      let mcpGuessesLimited = 0;
      for (let i = 0; i < 260; i += 1) {
        if ((await mcpList(`astra_tok_mcp_wrong_guess_${i}_padding`, 2000 + i)) === 429) {
          mcpGuessesLimited += 1;
        }
      }
      expect(mcpGuessesLimited).toBeGreaterThan(0);
      expect(await mcpList(mcpClient.token, 3000)).toBe(200);

      // Wyoming accepts its satellite's own token.
      const wyAddr = daemon.getEcosystemHandle()?.wyomingBridge?.address();
      if (!wyAddr) throw new Error("Wyoming did not start");
      const wy = new WyomingTcpClient(wyAddr.host, wyAddr.port, { authToken: satellite.token });
      try {
        await wy.connect();
        expect((await wy.describe()).type).toBe("info");
      } finally {
        wy.close();
      }

      // A revoked client is refused; the others keep working.
      expect(
        await rpc(
          daemon,
          "ecosystem.listeners.clients.revoke",
        )({
          listener: "mcpServer",
          id: mcpClient.client.id,
        }),
      ).toEqual({ revoked: true, listenerError: null });
      const mcpUrlAfter = daemon.getListenersStatus().mcpServer.baseUrl;
      if (!mcpUrlAfter) throw new Error("MCP server did not restart");
      const revokedRes = await fetch(mcpUrlAfter, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${mcpClient.token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      expect(revokedRes.status).toBe(401);
    } finally {
      await daemon.stop();
    }
  }, 60_000);

  it("says why with the issued token when the listener cannot come back up", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-per-client-restart-"));
    dirs.push(dir);
    // Something else already holds the port the Local API is set to.
    const squatter = createServer();
    await new Promise<void>((resolve) => squatter.listen(0, "127.0.0.1", resolve));
    const port = (squatter.address() as AddressInfo).port;
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      const cfg = daemon.getConfigStore();
      await cfg.update({
        listeners: {
          ...cfg.value.listeners,
          localApi: {
            ...cfg.value.listeners.localApi,
            enabled: true,
            port,
            bearerToken: API_TOKEN,
          },
        },
      });
      await daemon.syncListenersFromConfig().catch(() => undefined);
      const issued = (await rpc(
        daemon,
        "ecosystem.listeners.clients.issue",
      )({ listener: "localApi", label: "Editor" })) as Issued & { listenerError: string | null };
      expect(issued.token).toMatch(/^astra_tok_/);
      expect(issued.listenerError).toMatch(/EADDRINUSE|in use/i);
      expect(daemon.getListenersStatus().localApi.running).toBe(false);
    } finally {
      await daemon.stop();
      await new Promise<void>((resolve) => squatter.close(() => resolve()));
    }
  }, 60_000);
});
