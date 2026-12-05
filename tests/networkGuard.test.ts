import { execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import dns, { lookup as lookupByCallback } from "node:dns";
import { lookup as lookupByPromise } from "node:dns/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
import { SHARE_ENV, Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { BLOCKED_CODE, isLoopbackHost, type BlockedAttempt } from "./helpers/networkGuard.ts";
import {
  assertNoBlockedNetworkAttempts,
  drainBlockedNetworkAttempts,
} from "./setupNetworkGuard.ts";

// The guard that keeps a test run on this machine (tests/helpers/networkGuard.ts). Every
// address tried here that is not loopback is a documentation address (192.0.2.0/24,
// 198.51.100.0/24) or a name under `.example`: they belong to nobody, and the guard refuses
// them before anything is sent. Each test takes its own entries away again, or the check
// that runs after every test would fail it, as it is meant to.

const LAN_STAND_IN = "192.0.2.1";
const OTHER_STAND_IN = "198.51.100.1";
const PUBLIC_NAME = "public-host.example";
const repoRoot = dirname(import.meta.dirname);

/** The error an attempt ended with, or what it produced if it did not fail. */
type Outcome = { error: NodeJS.ErrnoException } | { value: unknown };

function settle(start: (done: (outcome: Outcome) => void) => void): Promise<Outcome> {
  return new Promise<Outcome>((resolve) => {
    const timer = setTimeout(() => resolve({ value: "nothing happened within 5 s" }), 5000);
    start((outcome) => {
      clearTimeout(timer);
      resolve(outcome);
    });
  });
}

const fromEmitter = (emitter: NodeJS.EventEmitter, good: string): Promise<Outcome> =>
  settle((done) => {
    emitter.once("error", (error: NodeJS.ErrnoException) => done({ error }));
    emitter.once(good, () => done({ value: good }));
  });

const fromPromise = (promise: Promise<unknown>): Promise<Outcome> =>
  promise.then(
    (value) => ({ value }),
    (error: NodeJS.ErrnoException) => ({ error }),
  );

/** The guard's own error, also when it is wrapped as the cause (`fetch failed`). */
function blockedCode(outcome: Outcome): string | undefined {
  if (!("error" in outcome)) return undefined;
  const cause = (outcome.error as { cause?: NodeJS.ErrnoException }).cause;
  return outcome.error.code === BLOCKED_CODE ? outcome.error.code : cause?.code;
}

/** Runs one attempt and expects it refused, written down with where it was going and from where. */
async function expectRefused(
  kind: string,
  destination: string,
  attempt: () => Promise<Outcome>,
): Promise<void> {
  expect(drainBlockedNetworkAttempts(), "entries left by an earlier step").toEqual([]);
  const outcome = await attempt();
  const attempts = drainBlockedNetworkAttempts();
  expect(blockedCode(outcome), `${kind} to ${destination}: ${JSON.stringify(outcome)}`).toBe(
    BLOCKED_CODE,
  );
  expect(attempts.length, `${kind} to ${destination} was not written down`).toBeGreaterThan(0);
  for (const entry of attempts) {
    expect(entry.kind).toBe(kind);
    expect(entry.destination).toContain(destination);
    expect(entry.pid).toBe(process.pid);
    // The stack names the test that did it.
    expect(entry.stack).toContain("networkGuard.test.ts");
  }
}

describe("which hosts are this machine", () => {
  it("counts loopback addresses, localhost and nothing else", () => {
    for (const host of [
      "127.0.0.1",
      "127.0.0.2",
      "127.255.255.254",
      "::1",
      "0:0:0:0:0:0:0:1",
      "::ffff:127.0.0.1",
      "localhost",
      "LOCALHOST",
    ]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    for (const host of [
      // A home network, the three private ranges, and the cloud metadata address.
      "192.168.1.1",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "169.254.169.254",
      "fe80::1",
      "fd00::1",
      "::ffff:192.168.1.1",
      // Every interface, broadcast and multicast.
      "0.0.0.0",
      "::",
      "255.255.255.255",
      "224.0.0.251",
      // Documentation addresses and names.
      LAN_STAND_IN,
      OTHER_STAND_IN,
      PUBLIC_NAME,
      "example.com",
      // Names and spellings that only look local.
      "localhost.example",
      "my.localhost",
      "127.0.0.1.example",
      "127.1",
      "2130706433",
      "",
      // Spellings Node does not take for an address, so it would ask a resolver about them.
      "127.0.0.1.",
      "localhost.",
      " localhost",
      "[::1]",
      "[127.0.0.1]",
      "127.0.0.1%lo",
    ]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });
});

describe("a connection off this machine is refused and written down", () => {
  it("net: connect, createConnection and a bare socket", async () => {
    await expectRefused("net.connect", `${LAN_STAND_IN}:9`, () =>
      fromEmitter(net.connect({ host: LAN_STAND_IN, port: 9 }), "connect"),
    );
    await expectRefused("net.connect", `${OTHER_STAND_IN}:9`, () =>
      fromEmitter(net.createConnection(9, OTHER_STAND_IN), "connect"),
    );
    await expectRefused("net.connect", `${LAN_STAND_IN}:9`, () =>
      fromEmitter(new net.Socket().connect(9, LAN_STAND_IN), "connect"),
    );
    await expectRefused("net.connect", `${PUBLIC_NAME}:80`, () =>
      fromEmitter(net.connect(80, PUBLIC_NAME), "connect"),
    );
  });

  it("the cloud metadata address, which a test once tried", async () => {
    // Only once the guard has been seen to refuse: then this cannot leave the machine either.
    await expectRefused("net.connect", `${LAN_STAND_IN}:80`, () =>
      fromEmitter(net.connect({ host: LAN_STAND_IN, port: 80 }), "connect"),
    );
    await expectRefused("net.connect", "169.254.169.254:80", () =>
      fromEmitter(net.connect({ host: "169.254.169.254", port: 80 }), "connect"),
    );
  });

  it("tls", async () => {
    await expectRefused("net.connect", `${LAN_STAND_IN}:443`, () =>
      fromEmitter(tls.connect({ host: LAN_STAND_IN, port: 443 }), "secureConnect"),
    );
    await expectRefused("net.connect", `${PUBLIC_NAME}:443`, () =>
      fromEmitter(tls.connect(443, PUBLIC_NAME), "secureConnect"),
    );
  });

  it("http, https and http2", async () => {
    await expectRefused("net.connect", `${LAN_STAND_IN}:80`, () =>
      fromEmitter(http.get(`http://${LAN_STAND_IN}/`), "response"),
    );
    await expectRefused("net.connect", `${PUBLIC_NAME}:80`, () =>
      fromEmitter(http.get(`http://${PUBLIC_NAME}/`), "response"),
    );
    await expectRefused("net.connect", `${OTHER_STAND_IN}:443`, () =>
      fromEmitter(https.get(`https://${OTHER_STAND_IN}/`), "response"),
    );
    // An http2 session over a socket that never opened says "connect" before it fails, so
    // only its error is waited for: no stream can be opened on it and nothing was sent.
    await expectRefused("net.connect", `${LAN_STAND_IN}:443`, () =>
      fromEmitter(http2.connect(`https://${LAN_STAND_IN}`), "never"),
    );
    await expectRefused("net.connect", `${LAN_STAND_IN}:80`, () =>
      fromEmitter(http2.connect(`http://${LAN_STAND_IN}`), "never"),
    );
  });

  it("fetch, given a string, a URL or a Request", async () => {
    await expectRefused("fetch", `${LAN_STAND_IN}:80`, () =>
      fromPromise(fetch(`http://${LAN_STAND_IN}/`)),
    );
    await expectRefused("fetch", `${OTHER_STAND_IN}:443`, () =>
      fromPromise(fetch(new URL(`https://${OTHER_STAND_IN}/v1/models`))),
    );
    await expectRefused("fetch", `${PUBLIC_NAME}:8443`, () =>
      fromPromise(fetch(new Request(`https://${PUBLIC_NAME}:8443/`, { method: "POST" }))),
    );
  });

  it("fetch sent on by a server on this machine to a host that is not", async () => {
    const server = http.createServer((_request, response) => {
      response.writeHead(302, { location: `http://${LAN_STAND_IN}:8080/next` }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    try {
      expect(drainBlockedNetworkAttempts()).toEqual([]);
      const outcome = await fromPromise(fetch(`http://127.0.0.1:${port}/`));
      expect(blockedCode(outcome)).toBe(BLOCKED_CODE);
      // Caught where the second connection is opened, inside Node's own fetch.
      expect(
        drainBlockedNetworkAttempts().map((entry) => `${entry.kind} ${entry.destination}`),
      ).toEqual([`net.connect ${LAN_STAND_IN}:8080`]);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("WebSocket", async () => {
    for (const [url, destination] of [
      [`ws://${LAN_STAND_IN}:8080/`, `${LAN_STAND_IN}:8080`],
      [`wss://${PUBLIC_NAME}/`, `${PUBLIC_NAME}:443`],
    ] as const) {
      expect(drainBlockedNetworkAttempts()).toEqual([]);
      const closed = await new Promise<string>((resolve) => {
        const socket = new WebSocket(url);
        socket.addEventListener("open", () => resolve("open"));
        socket.addEventListener("error", () => resolve("error"));
      });
      const attempts = drainBlockedNetworkAttempts();
      expect(closed).toBe("error");
      expect(attempts.map((entry) => `${entry.kind} ${entry.destination}`)).toEqual([
        `net.connect ${destination}`,
      ]);
      // The connection is opened from Node's own code; the entry still says who asked.
      expect(attempts[0]?.stack).toMatch(/Asked for at:[\s\S]*networkGuard\.test\.ts/);
    }
  });

  it("udp: send, connect and joining a multicast group", async () => {
    const socket = createSocket("udp4");
    try {
      await expectRefused("dgram.send", LAN_STAND_IN, () =>
        settle((done) =>
          socket.send("x", 9, LAN_STAND_IN, (error) => done(error ? { error } : { value: "sent" })),
        ),
      );
      await expectRefused("dgram.send", PUBLIC_NAME, () =>
        settle((done) =>
          socket.send(Buffer.from("x"), 0, 1, 53, PUBLIC_NAME, (error) =>
            done(error ? { error } : { value: "sent" }),
          ),
        ),
      );
      // No callback: the refusal is an 'error' event, as a failed send is.
      await expectRefused("dgram.send", OTHER_STAND_IN, () => {
        const outcome = fromEmitter(socket, "never");
        socket.send("x", 9, OTHER_STAND_IN);
        return outcome;
      });
      await expectRefused("dgram.connect", `${LAN_STAND_IN}:9`, () =>
        settle((done) => {
          socket.once("error", (error: NodeJS.ErrnoException) => done({ error }));
          socket.connect(9, LAN_STAND_IN);
        }),
      );
      await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
      await expectRefused("dgram.addMembership", "224.0.0.251", () =>
        fromPromise(
          new Promise((resolve) => {
            socket.addMembership("224.0.0.251");
            resolve("joined");
          }),
        ),
      );
    } finally {
      socket.close();
    }
  });
});

describe("looking up a name that is not this machine is refused and written down", () => {
  it("dns.lookup, by callback, by promise and promisified", async () => {
    await expectRefused("dns.lookup", PUBLIC_NAME, () =>
      settle((done) =>
        dns.lookup(PUBLIC_NAME, (error, address) => done(error ? { error } : { value: address })),
      ),
    );
    // The way src/core/web.ts and the plugin broker import it.
    await expectRefused("dns.lookup", PUBLIC_NAME, () =>
      settle((done) =>
        lookupByCallback(PUBLIC_NAME, { all: true }, (error, found) =>
          done(error ? { error } : { value: found }),
        ),
      ),
    );
    await expectRefused("dns.promises.lookup", PUBLIC_NAME, () =>
      fromPromise(lookupByPromise(PUBLIC_NAME)),
    );
    await expectRefused("dns.promises.lookup", PUBLIC_NAME, () =>
      fromPromise(dns.promises.lookup(PUBLIC_NAME, { all: true })),
    );
    await expectRefused("dns.lookup", PUBLIC_NAME, () =>
      fromPromise(promisify(dns.lookup)(PUBLIC_NAME)),
    );
  });

  it("dns.resolve*, reverse and a resolver of one's own", async () => {
    await expectRefused("dns.resolve4", PUBLIC_NAME, () =>
      settle((done) =>
        dns.resolve4(PUBLIC_NAME, (error, found) => done(error ? { error } : { value: found })),
      ),
    );
    await expectRefused("dns.resolve", PUBLIC_NAME, () =>
      settle((done) =>
        dns.resolve(PUBLIC_NAME, "TXT", (error, found) =>
          done(error ? { error } : { value: found }),
        ),
      ),
    );
    await expectRefused("dns.promises.resolveTxt", PUBLIC_NAME, () =>
      fromPromise(dns.promises.resolveTxt(PUBLIC_NAME)),
    );
    await expectRefused("dns.promises.resolve6", PUBLIC_NAME, () =>
      fromPromise(dns.promises.resolve6(PUBLIC_NAME)),
    );
    // A reverse lookup sends the address to a name server.
    await expectRefused("dns.reverse", LAN_STAND_IN, () =>
      settle((done) =>
        dns.reverse(LAN_STAND_IN, (error, found) => done(error ? { error } : { value: found })),
      ),
    );
    await expectRefused("dns.promises.reverse", OTHER_STAND_IN, () =>
      fromPromise(dns.promises.reverse(OTHER_STAND_IN)),
    );
    await expectRefused("dns.Resolver.resolve4", PUBLIC_NAME, () =>
      settle((done) =>
        new dns.Resolver().resolve4(PUBLIC_NAME, (error, found) =>
          done(error ? { error } : { value: found }),
        ),
      ),
    );
    await expectRefused("dns.promises.Resolver.resolveMx", PUBLIC_NAME, () =>
      fromPromise(new dns.promises.Resolver().resolveMx(PUBLIC_NAME)),
    );
    // An address is not a name, but `resolve` would still put it to a name server.
    await expectRefused("dns.promises.resolve4", LAN_STAND_IN, () =>
      fromPromise(dns.promises.resolve4(LAN_STAND_IN)),
    );
  });

  it("a spelling Node would ask a resolver about, however much it looks like an address", async () => {
    // With a dot after it, an address is a name to Node, and a name goes to a resolver.
    await expectRefused("dns.promises.lookup", `${OTHER_STAND_IN}.`, () =>
      fromPromise(lookupByPromise(`${OTHER_STAND_IN}.`)),
    );
    await expectRefused("dns.promises.lookup", "localhost.", () =>
      fromPromise(lookupByPromise("localhost.")),
    );
    await expectRefused("net.connect", "127.0.0.1.:9", () =>
      fromEmitter(net.connect({ host: "127.0.0.1.", port: 9 }), "connect"),
    );
    await expectRefused("fetch", "localhost.:80", () => fromPromise(fetch("http://localhost./")));
  });

  it("localhost, when the lookup handed to connect answers with another machine", async () => {
    const elsewhere: net.LookupFunction = (_host, options, callback) => {
      if (options.all) callback(null, [{ address: LAN_STAND_IN, family: 4 }]);
      else callback(null, LAN_STAND_IN, 4);
    };
    const looked = `(looked up as ${LAN_STAND_IN})`;
    await expectRefused("net.connect", `localhost:9 ${looked}`, () =>
      fromEmitter(net.connect({ host: "localhost", port: 9, lookup: elsewhere }), "connect"),
    );
    // Options that cannot be changed are not a way round it.
    await expectRefused("net.connect", `localhost:9 ${looked}`, () =>
      fromEmitter(
        net.connect(Object.freeze({ host: "localhost", port: 9, lookup: elsewhere })),
        "connect",
      ),
    );
    await expectRefused("net.connect", `localhost:9 ${looked}`, () =>
      fromEmitter(new net.Socket().connect({ port: 9, lookup: elsewhere }), "connect"),
    );
    await expectRefused("net.connect", `localhost:80 ${looked}`, () =>
      fromEmitter(http.get({ host: "localhost", port: 80, lookup: elsewhere }), "response"),
    );
  });

  it("localhost or a loopback address, when the name server asked is another machine", async () => {
    const promised = new dns.promises.Resolver();
    promised.setServers([LAN_STAND_IN]);
    await expectRefused("dns.promises.Resolver.resolve4", "localhost", () =>
      fromPromise(promised.resolve4("localhost")),
    );
    const byCallback = new dns.Resolver();
    byCallback.setServers([`${OTHER_STAND_IN}:5353`]);
    await expectRefused("dns.Resolver.reverse", "127.0.0.1", () =>
      settle((done) =>
        byCallback.reverse("127.0.0.1", (error, found) =>
          done(error ? { error } : { value: found }),
        ),
      ),
    );
  });
});

describe("this machine is still reachable", () => {
  it("tcp and http on 127.0.0.1, on another loopback address and by the name localhost", async () => {
    const server = http.createServer((_request, response) => response.end("here"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    try {
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("here");
      expect(await (await fetch(`http://localhost:${port}/`)).text()).toBe("here");
      const viaSocket = await fromEmitter(net.connect(port, "127.0.0.1"), "connect");
      expect(viaSocket).toEqual({ value: "connect" });
      // Nothing listens on 127.0.0.2: the refusal comes from this machine, not from the guard.
      const elsewhere = await fromEmitter(net.connect(port, "127.0.0.2"), "connect");
      expect(blockedCode(elsewhere)).toBeUndefined();
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    expect(drainBlockedNetworkAttempts()).toEqual([]);
  });

  it("a Unix socket or named pipe", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-guard-sock-"));
    const path =
      process.platform === "win32"
        ? `\\\\.\\pipe\\astra-guard-${process.pid}`
        : join(dir, "guard.sock");
    const server = net.createServer((socket) => socket.end("here"));
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      const heard = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(path);
        let text = "";
        socket.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
        socket.on("end", () => resolve(text));
        socket.on("error", reject);
      });
      expect(heard).toBe("here");
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
    expect(drainBlockedNetworkAttempts()).toEqual([]);
  });

  it("udp on 127.0.0.1", async () => {
    const receiver = createSocket("udp4");
    const sender = createSocket("udp4");
    try {
      await new Promise<void>((resolve) => receiver.bind(0, "127.0.0.1", resolve));
      const heard = new Promise<string>((resolve) =>
        receiver.once("message", (message) => resolve(message.toString("utf8"))),
      );
      await new Promise<void>((resolve, reject) =>
        sender.send("here", receiver.address().port, "127.0.0.1", (error) =>
          error ? reject(error) : resolve(),
        ),
      );
      expect(await heard).toBe("here");
    } finally {
      receiver.close();
      sender.close();
    }
    expect(drainBlockedNetworkAttempts()).toEqual([]);
  });

  it("looking up localhost or an address, which asks no name server", async () => {
    expect((await lookupByPromise("localhost")).address).toMatch(/^(127\.|::1$)/);
    expect((await lookupByPromise("127.0.0.1")).address).toBe("127.0.0.1");
    // An address is turned into itself without a question being sent, so it is let through.
    expect((await lookupByPromise(LAN_STAND_IN)).address).toBe(LAN_STAND_IN);
    expect(drainBlockedNetworkAttempts()).toEqual([]);
  });

  it("localhost by name, however connect is called, and by a lookup that answers with this machine", async () => {
    const server = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    const here: net.LookupFunction = (_host, options, callback) => {
      if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
      else callback(null, "127.0.0.1", 4);
    };
    const connected = async (socket: net.Socket): Promise<Outcome> => {
      const outcome = await fromEmitter(socket, "connect");
      socket.destroy();
      return outcome;
    };
    try {
      // One at a time: each is listened to from the moment it is made.
      for (const open of [
        () => net.connect({ host: "localhost", port, family: 4 }),
        () => net.connect({ host: "localhost", port, lookup: here }),
        () => net.connect(Object.freeze({ host: "localhost", port, lookup: here })),
        () => net.createConnection(port, "localhost"),
        () => new net.Socket().connect(port, "localhost"),
        () => new net.Socket().connect(port, "localhost", () => undefined),
        // No host at all is localhost.
        () => new net.Socket().connect({ port, lookup: here }),
      ]) {
        expect(await connected(open())).toEqual({ value: "connect" });
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    expect(drainBlockedNetworkAttempts()).toEqual([]);
  });

  it("a name server on this machine, asked about localhost", async () => {
    // It never answers; what matters is that the question was allowed to be put to it.
    const nameServer = createSocket("udp4");
    await new Promise<void>((resolve) => nameServer.bind(0, "127.0.0.1", resolve));
    try {
      const resolver = new dns.promises.Resolver({ timeout: 200, tries: 1 });
      resolver.setServers([`127.0.0.1:${nameServer.address().port}`]);
      const outcome = await fromPromise(resolver.resolve4("localhost"));
      expect(blockedCode(outcome)).toBeUndefined();
    } finally {
      nameServer.close();
    }
    expect(drainBlockedNetworkAttempts()).toEqual([]);
  });
});

describe("the test that tried is failed", () => {
  it("by the check that runs after every test, which names where it was going and from where", async () => {
    // Code under test that swallows the error: without the check, this test would pass.
    await fromEmitter(net.connect({ host: LAN_STAND_IN, port: 9 }), "connect");
    let message = "";
    try {
      assertNoBlockedNetworkAttempts();
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("tried to reach something other than this machine, 1 time(s)");
    expect(message).toContain(`net.connect to ${LAN_STAND_IN}:9 (from this test process)`);
    expect(message).toContain("networkGuard.test.ts");
    // Taken away by the check, so this test itself is not failed after it.
    expect(drainBlockedNetworkAttempts()).toEqual([]);
  });

  it("in a real run: a file whose tests swallow the refusal fails, the loopback test in it passes", async () => {
    const require = createRequire(import.meta.url);
    const vitestCli = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
    const run = await new Promise<{ code: number | null; output: string }>((resolve) => {
      execFile(
        process.execPath,
        [vitestCli, "run", "--config", "tests/fixtures/networkGuard/vitest.config.ts"],
        { cwd: repoRoot, env: { ...process.env, NO_COLOR: "1", CI: "" }, timeout: 60_000 },
        (error, stdout, stderr) => {
          const code = error && typeof error.code === "number" ? error.code : error ? null : 0;
          resolve({ code, output: `${stdout}\n${stderr}` });
        },
      );
    });
    expect(run.code, run.output).toBe(1);
    expect(run.output).toMatch(/Tests\s+2 failed \| 1 passed/);
    expect(run.output).toContain("tried to reach something other than this machine");
    expect(run.output).toContain("net.connect to 192.0.2.1:9");
    expect(run.output).toContain("fetch to 198.51.100.1:80");
    expect(run.output).toContain("leak.fixture.ts");
    // That run kept its own list; nothing it did is this test's.
    expect(drainBlockedNetworkAttempts()).toEqual([]);
  }, 90_000);
});

describe("a Node child or thread started by a test has the same guard", () => {
  const runNode = (args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile(process.execPath, [...args], { env, timeout: 20_000 }, (error, stdout, stderr) =>
        error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(stdout.trim()),
      );
    });

  // A child without the guard says so and tries nothing: this test must not be the one
  // that reaches off the machine.
  const CHILD = `
    const net = require("node:net");
    if (!globalThis[Symbol.for("astra-navi.tests.networkGuard")]) console.log("no guard");
    else net.connect({ host: "${LAN_STAND_IN}", port: 9 }).once("error", (error) => {
      fetch("http://${PUBLIC_NAME}/").catch((failed) => {
        console.log([error.code, failed.cause && failed.cause.code].join(" "));
      });
    });`;
  const CHILD_ENTRIES = [`net.connect ${LAN_STAND_IN}:9`, `fetch ${PUBLIC_NAME}:80`];

  function expectFromChild(attempts: readonly BlockedAttempt[]): void {
    expect(attempts.map((entry) => `${entry.kind} ${entry.destination}`)).toEqual(CHILD_ENTRIES);
    for (const entry of attempts) {
      expect(entry.pid).not.toBe(process.pid);
      expect(entry.program).toContain("node");
      expect(entry.stack).toMatch(/guarded(Connect|Fetch)/);
    }
  }

  it("a child: refused there, and failed here", async () => {
    expect(await runNode(["-e", CHILD])).toBe(`${BLOCKED_CODE} ${BLOCKED_CODE}`);
    // The child cannot fail this test itself; what it wrote down does.
    let message = "";
    try {
      assertNoBlockedNetworkAttempts();
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain(`net.connect to ${LAN_STAND_IN}:9 (from child `);
    expect(message).toContain(`fetch to ${PUBLIC_NAME}:80 (from child `);
  });

  it("a child of a child, and a child given a copy of the environment", async () => {
    const grandchild = `
      const { execFileSync } = require("node:child_process");
      process.stdout.write(execFileSync(process.execPath, ["-e", ${JSON.stringify(CHILD)}]));`;
    expect(await runNode(["-e", grandchild], { ...process.env, EXTRA: "1" })).toBe(
      `${BLOCKED_CODE} ${BLOCKED_CODE}`,
    );
    expectFromChild(drainBlockedNetworkAttempts());
  });

  it("a worker thread: from a file, from text of either kind, with an environment shared or its own", async () => {
    // A thread without the guard says so and tries nothing: this test must not be the
    // one that reaches off the machine.
    const attempt = `
      if (!globalThis[Symbol.for("astra-navi.tests.networkGuard")]) parentPort.postMessage("no guard");
      else net.connect({ host: "${LAN_STAND_IN}", port: 9 })
        .once("error", (error) => parentPort.postMessage(String(error.code)))
        .once("connect", () => parentPort.postMessage("connected"));`;
    const code = `const { parentPort } = require("node:worker_threads");
      const net = require("node:net");${attempt}`;
    const moduleCode = `import { parentPort } from "node:worker_threads";
      import net from "node:net";${attempt}`;
    const dir = await mkdtemp(join(tmpdir(), "astra-guard-worker-"));
    const file = join(dir, "worker.cjs");
    await writeFile(file, code, "utf8");
    const heard = (worker: Worker): Promise<string> =>
      new Promise<string>((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
      });
    try {
      for (const start of [
        () => new Worker(code, { eval: true }),
        () => new Worker(moduleCode, { eval: true }),
        () => new Worker(file),
        () => new Worker(file, { env: SHARE_ENV }),
        // Options of its own are kept, and the guard is added to them.
        () => new Worker(file, { env: { ...process.env, NODE_OPTIONS: "--no-deprecation" } }),
      ]) {
        const worker = start();
        expect(await heard(worker)).toBe(BLOCKED_CODE);
        await worker.terminate();
        // A thread has a list of its own, so it writes its entry down as a child does.
        const attempts = drainBlockedNetworkAttempts();
        expect(attempts.map((entry) => entry.destination)).toEqual([`${LAN_STAND_IN}:9`]);
        expect(attempts[0]?.pid).toBe(process.pid);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("is not there for a child given an environment without NODE_OPTIONS, which is why the kernel run exists", async () => {
    // Stated so that nobody takes the in-process guard for more than it is: this child is
    // not guarded, so it does nothing but say whether it was.
    const guarded = await runNode(
      ["-p", `Boolean(globalThis[Symbol.for("astra-navi.tests.networkGuard")])`],
      { PATH: process.env["PATH"] },
    );
    expect(guarded).toBe("false");
    expect(
      await runNode(["-p", `Boolean(globalThis[Symbol.for("astra-navi.tests.networkGuard")])`]),
    ).toBe("true");
  });
});
