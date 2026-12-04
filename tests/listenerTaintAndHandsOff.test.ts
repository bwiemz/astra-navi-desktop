import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import { WyomingTcpClient } from "../plugins/home-assistant-mqtt/wyoming.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const API_TOKEN = generateListenerToken();
const MCP_TOKEN = generateListenerToken();
const WYOMING_TOKEN = generateListenerToken();

/** Sets the conversation's taint latch the way reading a web page does. */
function setConversationTaint(daemon: AstraDaemon, tainted: boolean): void {
  const brain = daemon.getBrain();
  if (!brain) throw new Error("Expected the daemon's Brain");
  (brain as unknown as { readOutsideText: boolean }).readOutsideText = tainted;
  expect(brain.hasReadOutsideText()).toBe(tainted);
}

describe("Listener taint latch and hands-off through a real AstraDaemon", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function bootDaemon(prefix: string): Promise<AstraDaemon> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(dir);
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    return daemon;
  }

  it("refuses Local API and MCP server reads while the conversation holds outside text, and serves them again once it does not", async () => {
    const daemon = await bootDaemon("astra-listener-taint-");
    try {
      const memory = daemon.getMemoryStore();
      if (!memory) throw new Error("Expected the daemon's MemoryStore");
      await memory.save({
        kind: "fact",
        text: "TAINT_PROBE_SHARED_FACT",
        provenanceClass: "owner_direct",
        visibility: "shared",
      });
      const cfg = daemon.getConfigStore();
      await cfg.update({
        listeners: {
          ...cfg.value.listeners,
          localApi: {
            enabled: true,
            host: "127.0.0.1",
            port: 0,
            bearerToken: API_TOKEN,
            allowedNamespaces: [""],
            allowedVisibilities: ["public", "shared"],
          },
          mcpServer: {
            enabled: true,
            transport: "http",
            host: "127.0.0.1",
            port: 0,
            bearerToken: MCP_TOKEN,
            allowedNamespaces: [""],
            allowedVisibilities: ["public", "shared"],
          },
        },
      });
      await daemon.syncListenersFromConfig();
      const status = daemon.getListenersStatus();
      const apiUrl = status.localApi.baseUrl;
      const mcpUrl = status.mcpServer.baseUrl;
      if (!apiUrl || !mcpUrl) throw new Error("Listeners did not start");

      const readMemory = (): Promise<Response> =>
        fetch(`${apiUrl}/v1/memory`, { headers: { Authorization: `Bearer ${API_TOKEN}` } });
      const mcpSearch = async (id: number): Promise<string> =>
        (
          await fetch(mcpUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${MCP_TOKEN}` },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: { name: "memory_search", arguments: { query: "TAINT_PROBE" } },
            }),
          })
        ).text();

      const clean = await readMemory();
      expect(clean.status).toBe(200);
      expect(await clean.text()).toContain("TAINT_PROBE_SHARED_FACT");
      expect(await mcpSearch(1)).toContain("TAINT_PROBE_SHARED_FACT");

      setConversationTaint(daemon, true);
      const tainted = await readMemory();
      expect(tainted.status).toBe(403);
      expect(await tainted.text()).toMatch(/taint/i);
      const taintedMcp = await mcpSearch(2);
      expect(taintedMcp).not.toContain("TAINT_PROBE_SHARED_FACT");
      expect((JSON.parse(taintedMcp) as { error?: { code: number } }).error?.code).toBe(-32003);

      setConversationTaint(daemon, false);
      expect((await readMemory()).status).toBe(200);
      expect(await mcpSearch(3)).toContain("TAINT_PROBE_SHARED_FACT");
    } finally {
      await daemon.stop();
    }
  });

  it("refuses Wyoming satellite input while hands-off is on and accepts it again when it is off", async () => {
    const daemon = await bootDaemon("astra-wyoming-handsoff-");
    try {
      const cfg = daemon.getConfigStore();
      await cfg.update({
        listeners: {
          ...cfg.value.listeners,
          wyoming: {
            enabled: true,
            lanOptIn: false,
            host: "127.0.0.1",
            port: 0,
            authToken: WYOMING_TOKEN,
          },
        },
      });
      await daemon.syncListenersFromConfig();
      const addr = daemon.getEcosystemHandle()?.wyomingBridge?.address();
      if (!addr) throw new Error("Wyoming listener did not start");

      const client = new WyomingTcpClient(addr.host, addr.port, { authToken: WYOMING_TOKEN });
      await client.connect();
      try {
        const audio = Buffer.alloc(320);
        const accepted = await client.transcribe(audio);
        expect(accepted.type).toBe("transcript");

        await daemon.setHandsOff(true);
        const refused = await client.transcribe(audio);
        expect(refused.type).toBe("error");
        expect(refused.data?.["code"]).toBe("blocked");
        expect(String(refused.data?.["text"])).toMatch(/hands-off/i);
        // Drain the refusals of the remaining frames of that utterance.
        for (let i = 0; i < 3; i += 1) {
          expect((await client.nextEvent()).data?.["code"]).toBe("blocked");
        }
        // Describing the service is not input and still works.
        expect((await client.describe()).type).toBe("info");

        await daemon.setHandsOff(false);
        expect((await client.transcribe(audio)).type).toBe("transcript");
      } finally {
        await client.close();
      }
    } finally {
      await daemon.stop();
    }
  });
});
