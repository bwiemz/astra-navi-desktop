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

// Every spelling of a forbidden address is caught, not only the dotted-quad one: the address
// is parsed into its 8 groups and any IPv4 it carries is checked as IPv4.
const forbiddenSpellings: ReadonlyArray<readonly [string, string]> = [
  ["IPv4-mapped, hex", "::ffff:a9fe:a9fe"],
  ["IPv4-mapped, dotted", "::ffff:169.254.169.254"],
  ["IPv4-mapped, expanded + dotted", "0:0:0:0:0:ffff:169.254.169.254"],
  ["IPv4-mapped, expanded + hex", "0:0:0:0:0:ffff:a9fe:a9fe"],
  ["IPv4-mapped, zero-padded", "0000:0000:0000:0000:0000:ffff:a9fe:a9fe"],
  ["IPv4-mapped, upper case", "::FFFF:A9FE:A9FE"],
  ["IPv4-mapped, bracketed", "[::ffff:a9fe:a9fe]"],
  ["IPv4-compatible, hex", "::a9fe:a9fe"],
  ["IPv4-compatible, dotted", "::169.254.169.254"],
  ["IPv4-translated (SIIT)", "::ffff:0:a9fe:a9fe"],
  ["NAT64 well-known prefix", "64:ff9b::a9fe:a9fe"],
  ["NAT64, dotted", "64:ff9b::169.254.169.254"],
  ["link-local with zone id", "fe80::1%eth0"],
  ["link-local, upper case", "FE80::1"],
  ["link-local, top of /10", "febf:ffff::1"],
  ["unspecified, expanded", "0:0:0:0:0:0:0:0"],
  ["unspecified, IPv4 inside IPv6", "::0.0.0.0"],
  ["IPv4 'this network'", "0.1.2.3"],
  ["IPv4 multicast inside IPv6", "::ffff:e000:1"],
  ["IPv4 reserved 240/4", "240.0.0.1"],
  ["IPv4 broadcast", "255.255.255.255"],
  ["IPv6 multicast, upper case", "FF02::1"],
  ["not an IP address at all", "metadata.google.internal"],
];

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

  it.each(forbiddenSpellings)("refuses %s (%s) in any spelling", (_label, address) => {
    expect(isForbiddenPluginAddress(address)).toBe(true);
  });
});

/**
 * The broker listens on a Unix socket, which the plugin sandbox binds into bubblewrap. It is
 * started only there, on Linux: on any other system `PluginSandbox.execute` refuses a plugin
 * before a broker starts (pluginSandboxEntryPath and pluginSigning show it on Windows). Windows'
 * `net` takes no socket file for a server, so these are run where a Unix socket can be.
 */
const whereUnixSockets = describe.skipIf(process.platform === "win32");

whereUnixSockets("plugin network broker (host side), on its socket", () => {
  it.each(forbiddenSpellings)(
    "never connects a declared name whose resolved address is %s (%s)",
    async (_label, address) => {
      const { broker, socketPath } = await startBroker({
        destinations: [{ host: "svc.example.test", port: 8123 }],
        resolveHost: async () => [address],
      });
      await rawRequest(socketPath, "CONNECT svc.example.test 8123");
      expect(broker.events.at(-1)).toMatchObject({ allowed: false });
      expect(broker.events.at(-1)?.reason).toMatch(/link-local, unspecified or multicast/);
    },
  );

  it("checks every resolved address and connects to the address it checked (no rebinding)", async () => {
    const srv = await echoServer("RESOLVED");
    const { broker, socketPath } = await startBroker({
      destinations: [{ host: "svc.example.test", port: srv.port }],
      // A name that answers with a good and a metadata address is refused outright.
      resolveHost: async (host) =>
        host === "svc.example.test" ? ["127.0.0.1", "::ffff:a9fe:a9fe"] : [],
    });
    await rawRequest(socketPath, `CONNECT svc.example.test ${srv.port}`);
    expect(broker.events.at(-1)).toMatchObject({ allowed: false });
    expect(srv.hits()).toBe(0);

    let calls = 0;
    const second = await startBroker({
      destinations: [{ host: "svc.example.test", port: srv.port }],
      // Resolved once per connection; the socket goes to that literal address, so a resolver
      // that answers differently a moment later cannot redirect it.
      resolveHost: async () => {
        calls += 1;
        return calls === 1 ? ["127.0.0.1"] : ["169.254.169.254"];
      },
    });
    expect(await rawRequest(second.socketPath, `CONNECT svc.example.test ${srv.port}`)).toBe(
      "RESOLVED",
    );
    expect(calls).toBe(1);
    expect(srv.hits()).toBe(1);
  });

  it("refuses loopback and LAN in other spellings: the allowlist matches the declared host only", async () => {
    const srv = await echoServer("LOOPBACK");
    const { broker, socketPath } = await startBroker({
      destinations: [{ host: "127.0.0.1", port: srv.port }],
      allowPublicWeb: true,
    });
    for (const spelling of [
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "0:0:0:0:0:ffff:7f00:1",
      "127.1",
    ]) {
      await rawRequest(socketPath, `CONNECT ${spelling} ${srv.port}`);
      expect(broker.events.at(-1), spelling).toMatchObject({ allowed: false });
    }
    // read_web: public 80/443 only, judged on the IPv4 an IPv6 literal carries.
    for (const spelling of ["::ffff:7f00:1", "::ffff:c0a8:105", "::ffff:10.0.0.1", "::a00:1"]) {
      await rawRequest(socketPath, `CONNECT ${spelling} 80`);
      expect(broker.events.at(-1), spelling).toMatchObject({ allowed: false });
    }
    expect(srv.hits()).toBe(0);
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

  it("gives up on a name lookup that never answers instead of holding the slot", async () => {
    const { broker, socketPath } = await startBroker({
      destinations: [{ host: "slow.example.test", port: 8123 }],
      connectTimeoutMs: 200,
      resolveHost: () => new Promise<string[]>(() => undefined),
    });
    const started = Date.now();
    await rawRequest(socketPath, "CONNECT slow.example.test 8123");
    expect(Date.now() - started).toBeLessThan(3000);
    expect(broker.events.at(-1)).toMatchObject({ allowed: false });
    expect(broker.events.at(-1)?.reason).toMatch(/Could not resolve/);
  });

  it("refuses a plugin-declared name that resolves to loopback on one of Astra's own ports", async () => {
    const astra = await echoServer("ASTRA_LOCAL_API");
    const { broker, socketPath } = await startBroker({
      destinations: [
        { host: "127.0.0.1.nip.example", port: astra.port, origin: "plugin" },
        { host: "my-astra.example", port: astra.port, origin: "user" },
      ],
      reservedLoopbackPorts: [astra.port],
      resolveHost: async () => ["127.0.0.1"],
    });
    expect(await rawRequest(socketPath, `CONNECT 127.0.0.1.nip.example ${astra.port}`)).toBe("");
    expect(broker.events.at(-1)?.reason).toMatch(/one of Astra's own services/);
    expect(astra.hits()).toBe(0);
    // The same address, configured by the user, is theirs to allow.
    expect(await rawRequest(socketPath, `CONNECT my-astra.example ${astra.port}`)).toBe(
      "ASTRA_LOCAL_API",
    );
    expect(astra.hits()).toBe(1);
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
