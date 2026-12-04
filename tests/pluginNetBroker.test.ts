import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createNetServer, connect as netConnect, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isForbiddenPluginAddress,
  parsePluginNetDestination,
  PluginNetBroker,
} from "../src/core/pluginNetBroker.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0)
    await cleanups
      .pop()?.()
      .catch(() => undefined);
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-netbroker-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A TCP server on 127.0.0.1 that answers every connection and counts them. */
async function echoServer(reply = "PONG"): Promise<{ port: number; hits: () => number }> {
  let hits = 0;
  const server: Server = createNetServer((socket) => {
    hits += 1;
    socket.once("data", () => socket.end(reply));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  return { port: addr.port, hits: () => hits };
}

async function startBroker(
  options: Omit<Parameters<typeof PluginNetBroker.listen>[0], "socketPath">,
): Promise<{ broker: PluginNetBroker; socketPath: string }> {
  const socketPath = join(await tempDir(), "net.sock");
  const broker = await PluginNetBroker.listen({ socketPath, ...options });
  cleanups.push(() => broker.close());
  return { broker, socketPath };
}

/** Speaks the broker protocol directly, as a plugin that bypassed the in-sandbox shim would. */
function rawRequest(socketPath: string, header: string, payload = "PING"): Promise<string> {
  return new Promise((resolve) => {
    const s = netConnect({ path: socketPath });
    let data = "";
    s.on("data", (c: Buffer) => {
      data += c.toString("utf8");
    });
    s.on("error", () => resolve(`ERROR:${data}`));
    s.on("close", () => resolve(data));
    s.write(`${header}\n${payload}`);
  });
}

describe("plugin network broker (host side)", () => {
  it("parses declared destinations and refuses a host without a port", () => {
    expect(parsePluginNetDestination("http://127.0.0.1:4455")).toEqual({
      host: "127.0.0.1",
      port: 4455,
    });
    expect(parsePluginNetDestination("https://HomeAssistant.local")).toEqual({
      host: "homeassistant.local",
      port: 443,
    });
    expect(parsePluginNetDestination("ws://[::1]:4455/")).toEqual({ host: "::1", port: 4455 });
    expect(parsePluginNetDestination("192.168.1.5:8123")).toEqual({
      host: "192.168.1.5",
      port: 8123,
    });
    expect(parsePluginNetDestination("192.168.1.5")).toBeNull();
    expect(parsePluginNetDestination("http://user:pw@10.0.0.2:80")).toBeNull();
    expect(parsePluginNetDestination("ftp://10.0.0.2:21")).toBeNull();
    expect(parsePluginNetDestination("10.0.0.2:0")).toBeNull();
  });

  it("classifies link-local, unspecified and multicast as never reachable", () => {
    for (const a of [
      "169.254.169.254",
      "0.0.0.0",
      "224.0.0.1",
      "fe80::1",
      "::",
      "::ffff:169.254.169.254",
      "ff02::1",
    ]) {
      expect(isForbiddenPluginAddress(a), a).toBe(true);
    }
    for (const a of ["127.0.0.1", "192.168.1.5", "::1", "10.1.2.3", "93.184.216.34"]) {
      expect(isForbiddenPluginAddress(a), a).toBe(false);
    }
  });

  it("connects a declared host:port and copies bytes both ways", async () => {
    const srv = await echoServer();
    const { broker, socketPath } = await startBroker({
      destinations: [{ host: "127.0.0.1", port: srv.port }],
    });
    expect(await rawRequest(socketPath, `CONNECT 127.0.0.1 ${srv.port}`)).toBe("PONG");
    expect(await rawRequest(socketPath, `CONNECT localhost ${srv.port}`)).toBe("PONG");
    expect(srv.hits()).toBe(2);
    expect(broker.events.filter((e) => e.allowed)).toHaveLength(2);
  });

  it("refuses another port on the same host, and the other service never sees a connection", async () => {
    const declared = await echoServer();
    const other = await echoServer("SECRET");
    const { broker, socketPath } = await startBroker({
      destinations: [{ host: "127.0.0.1", port: declared.port }],
    });
    const reply = await rawRequest(socketPath, `CONNECT 127.0.0.1 ${other.port}`);
    expect(reply).not.toContain("SECRET");
    expect(other.hits()).toBe(0);
    expect(broker.events.at(-1)).toMatchObject({ allowed: false, port: other.port });
  });

  it("refuses a declared name that resolves to a link-local (metadata) address", async () => {
    const { broker, socketPath } = await startBroker({
      destinations: [{ host: "ha.example.test", port: 8123 }],
      resolveHost: async () => ["169.254.169.254"],
    });
    await rawRequest(socketPath, "CONNECT ha.example.test 8123");
    expect(broker.events.at(-1)).toMatchObject({ allowed: false });
    expect(broker.events.at(-1)?.reason).toMatch(/link-local/);
  });

  it("read_web reaches only public addresses on 80/443, never this computer or the LAN", async () => {
    const srv = await echoServer("LOCAL");
    const { broker, socketPath } = await startBroker({
      destinations: [],
      allowPublicWeb: true,
      resolveHost: async (host) =>
        host === "rebind.example.test" ? ["127.0.0.1"] : ["192.168.1.9"],
    });
    expect(await rawRequest(socketPath, `CONNECT 127.0.0.1 ${srv.port}`)).toBe("");
    expect(await rawRequest(socketPath, "CONNECT rebind.example.test 80")).toBe("");
    expect(await rawRequest(socketPath, "CONNECT nas.example.test 443")).toBe("");
    expect(srv.hits()).toBe(0);
    const reasons = broker.events.map((e) => e.reason ?? "");
    expect(reasons[0]).toMatch(/not a destination/);
    expect(reasons[1]).toMatch(/not a public internet address/);
    expect(reasons[2]).toMatch(/not a public internet address/);
  });

  it("refuses malformed destination lines", async () => {
    const srv = await echoServer();
    const { broker, socketPath } = await startBroker({
      destinations: [{ host: "127.0.0.1", port: srv.port }],
    });
    await rawRequest(socketPath, `GET / HTTP/1.1`);
    await rawRequest(socketPath, `CONNECT 127.0.0.1 ${srv.port} extra`);
    expect(srv.hits()).toBe(0);
    expect(broker.events.every((e) => !e.allowed)).toBe(true);
  });

  it("stops copying at the byte limit and caps connections per run", async () => {
    const big = "x".repeat(64 * 1024);
    let hits = 0;
    const server = createNetServer((socket) => {
      hits += 1;
      socket.once("data", () => socket.end(big));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;
    const { broker, socketPath } = await startBroker({
      destinations: [{ host: "127.0.0.1", port }],
      maxBytes: 8 * 1024,
      maxConnections: 2,
    });
    const reply = await rawRequest(socketPath, `CONNECT 127.0.0.1 ${port}`);
    expect(reply.length).toBeLessThan(big.length);
    expect(broker.events.some((e) => /byte limit/.test(e.reason ?? ""))).toBe(true);

    await rawRequest(socketPath, `CONNECT 127.0.0.1 ${port}`);
    await rawRequest(socketPath, `CONNECT 127.0.0.1 ${port}`);
    expect(hits).toBe(2);
    expect(broker.events.some((e) => /connection limit/.test(e.reason ?? ""))).toBe(true);
  });
});
