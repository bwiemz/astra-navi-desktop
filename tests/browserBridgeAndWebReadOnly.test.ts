import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import {
  decodeNativeMessages,
  encodeNativeMessage,
  NATIVE_HOST_NAME,
  NativeBrowserDomClient,
  type BrowserDomState,
} from "../src/core/semanticBridge.ts";
import { fetchJson, readWebPage } from "../src/core/web.ts";
import { isListening, localIpcPath } from "./helpers/localIpc.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * PRIVACY.md §3.3 and §5: web lookups only read public pages, and the browser extension
 * talks to the desktop app only over local stdio Native Messaging and refuses private tabs.
 *
 * The extension test runs the whole chain as shipped: the desktop app's
 * `NativeBrowserDomClient` -> the real native host (`browser-bridge/native-host.mjs`, a child
 * process speaking length-prefixed JSON on stdin/stdout) -> the real extension script
 * (`browser-bridge/background.js`), run in a VM context whose `chrome` global is a stand-in
 * for the browser's tabs and native-messaging APIs.
 */

const ROOT = join(import.meta.dirname, "..");
const HOST_SCRIPT = join(ROOT, "browser-bridge", "native-host.mjs");
const BACKGROUND_SCRIPT = join(ROOT, "browser-bridge", "background.js");
const CONTENT_SCRIPT = join(ROOT, "browser-bridge", "content.js");
const PAGE_URL = "https://docs.example.org/spec";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  what = "condition",
): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Starting Node twice is slow on Windows: room for it, still well short of a hang. */
const BRIDGE_TEST_MS = 20_000;

interface BrowserTab {
  id: number;
  url: string;
  incognito: boolean;
}

interface BridgeRig {
  client: NativeBrowserDomClient;
  /** Native host names the extension asked the browser to connect to. */
  connectedHosts: string[];
  /** Each DOM extraction the extension asked a tab's content script for. */
  extractions: { tabId: number; message: unknown }[];
}

/** Starts the real native host and the real extension script, joined by the host's stdio. */
async function startBridge(activeTab: BrowserTab, page: BrowserDomState): Promise<BridgeRig> {
  const dir = await makeTempDir("astra-dom-bridge-");
  // A named pipe on Windows. Given a socket file's path there, the host's listen failed and it
  // died, and the test waited for a file that a pipe never makes.
  const socketPath = localIpcPath(dir, "dom");
  const host: ChildProcessWithoutNullStreams = spawn(process.execPath, [HOST_SCRIPT], {
    cwd: ROOT,
    env: {
      ...process.env,
      // Both point inside the temp dir, so the host never touches the real data folder.
      ASTRA_NAVI_DOM_SOCKET: socketPath,
      XDG_DATA_HOME: join(dir, "xdg"),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let hostErrors = "";
  host.stderr.on("data", (chunk: Buffer) => {
    hostErrors += chunk.toString("utf8");
  });
  cleanups.push(async () => {
    if (host.exitCode !== null || host.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => host.once("exit", () => resolve()));
    host.stdin.end();
    const timer = setTimeout(() => host.kill("SIGKILL"), 2000);
    await exited;
    clearTimeout(timer);
  });

  // The browser's side of the native-messaging port: frames go to the host's stdin and
  // frames from its stdout come back to the extension's onMessage listeners.
  const portListeners: ((message: unknown) => void)[] = [];
  let pending: Buffer = Buffer.alloc(0);
  host.stdout.on("data", (chunk: Buffer) => {
    const decoded = decodeNativeMessages(Buffer.concat([pending, chunk]));
    pending = Buffer.from(decoded.rest);
    for (const message of decoded.messages) {
      for (const listener of portListeners) listener(message);
    }
  });
  const port = {
    onMessage: { addListener: (fn: (message: unknown) => void) => portListeners.push(fn) },
    onDisconnect: { addListener: () => undefined },
    postMessage: (message: unknown) => {
      host.stdin.write(encodeNativeMessage(message));
    },
  };

  const connectedHosts: string[] = [];
  const extractions: { tabId: number; message: unknown }[] = [];
  const chrome = {
    runtime: {
      lastError: undefined as { message?: string } | undefined,
      connectNative: (name: string) => {
        connectedHosts.push(name);
        return port;
      },
    },
    tabs: {
      query: (_query: unknown, callback: (tabs: BrowserTab[]) => void) => {
        callback([activeTab]);
      },
      sendMessage: (
        tabId: number,
        message: unknown,
        callback: (response: { ok: boolean; data?: BrowserDomState }) => void,
      ) => {
        extractions.push({ tabId, message });
        callback({ ok: true, data: page });
      },
    },
  };
  runInContext(readFileSync(BACKGROUND_SCRIPT, "utf8"), createContext({ chrome, URL, setTimeout }), {
    filename: "background.js",
  });

  await waitFor(
    async () => {
      if (host.exitCode !== null || host.signalCode !== null) {
        throw new Error(
          `The native host ended (${host.exitCode ?? host.signalCode}) before it listened: ${hostErrors.trim()}`,
        );
      }
      return isListening(socketPath);
    },
    10_000,
    "the native host to listen",
  );
  const client = new NativeBrowserDomClient({
    allowlist: () => ["https://docs.example.org"],
    socketPath: () => socketPath,
    timeoutMs: 4000,
  });
  return { client, connectedHosts, extractions };
}

const PAGE: BrowserDomState = {
  url: PAGE_URL,
  title: "Spec",
  articleText: "Read through the extension, not a screenshot.",
};

describe("browser-bridge: desktop app -> native host (stdio) -> extension", () => {
  it(
    "refuses a private-browsing tab end to end and never asks it for its page",
    async () => {
      const rig = await startBridge({ id: 7, url: PAGE_URL, incognito: true }, PAGE);

      await expect(rig.client.readPage(PAGE_URL)).rejects.toThrow(
        "Private browsing tabs are excluded from local DOM inspection.",
      );
      expect(rig.extractions).toEqual([]);
      expect(rig.connectedHosts).toEqual([NATIVE_HOST_NAME]);
    },
    testLimit(BRIDGE_TEST_MS),
  );

  it(
    "reads an ordinary tab on an allowed site through the same chain",
    async () => {
      const rig = await startBridge({ id: 7, url: PAGE_URL, incognito: false }, PAGE);

      await expect(rig.client.readPage(PAGE_URL)).resolves.toEqual(PAGE);
      expect(rig.extractions).toEqual([{ tabId: 7, message: { type: "extract" } }]);
      expect(rig.connectedHosts).toEqual([NATIVE_HOST_NAME]);
    },
    testLimit(BRIDGE_TEST_MS),
  );

  it("uses no network API in the extension's scripts", () => {
    for (const script of [BACKGROUND_SCRIPT, CONTENT_SCRIPT]) {
      const source = readFileSync(script, "utf8");
      expect(source).not.toMatch(
        /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|\bimport\s*\(/,
      );
    }
    expect(readFileSync(BACKGROUND_SCRIPT, "utf8")).toContain("connectNative(HOST_NAME)");
  });

  it(
    "survives an abrupt desktop socket disconnect without exiting and continues serving",
    async () => {
      const rig = await startBridge({ id: 7, url: PAGE_URL, incognito: false }, PAGE);
      // Force an abrupt client connection close before the request finishes.
      const socketPath = rig.client["socketPath"]();
      const { connect } = await import("node:net");
      await new Promise<void>((resolve) => {
        const sock = connect(socketPath, () => {
          sock.destroy();
          resolve();
        });
      });
      await new Promise((r) => setTimeout(r, 80));
      await expect(rig.client.readPage(PAGE_URL)).resolves.toEqual(PAGE);
    },
    testLimit(BRIDGE_TEST_MS),
  );

  it(
    "keeps both native-host instances alive on non-clashing sockets when two browsers connect",
    async () => {
      const dir = await makeTempDir("astra-dom-multi-");
      const primarySock = localIpcPath(dir, "dom-bridge");
      const spawnHost = () => {
        const host = spawn(process.execPath, [HOST_SCRIPT], {
          env: {
            ...process.env,
            ASTRA_NAVI_DOM_SOCKET: primarySock,
            XDG_DATA_HOME: join(dir, "xdg"),
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        cleanups.push(async () => {
          if (host.exitCode !== null || host.signalCode !== null) return;
          const exited = new Promise<void>((resolve) => host.once("exit", () => resolve()));
          host.stdin.end();
          const timer = setTimeout(() => host.kill("SIGKILL"), 2000);
          await exited;
          clearTimeout(timer);
        });
        return host;
      };
      const host1 = spawnHost();
      await waitFor(async () => isListening(primarySock), 10_000, "first native host socket");
      const host2 = spawnHost();
      const siblingSock =
        process.platform === "win32"
          ? `${primarySock}-${host2.pid}`
          : join(dir, `dom-bridge.${host2.pid}.sock`);
      await waitFor(async () => isListening(siblingSock), 10_000, "second native host sibling socket");
      expect(host1.exitCode).toBeNull();
      expect(host2.exitCode).toBeNull();
      expect(await isListening(primarySock)).toBe(true);
      expect(await isListening(siblingSock)).toBe(true);
    },
    testLimit(BRIDGE_TEST_MS),
  );
});

interface SeenRequest {
  method: string;
  url: string;
  bodyBytes: number;
}

async function startRecordingServer(
  respond: (req: IncomingMessage) => {
    status: number;
    headers: Record<string, string>;
    body: string;
  },
): Promise<{ origin: string; seen: SeenRequest[] }> {
  const seen: SeenRequest[] = [];
  const server: Server = createServer((req, res) => {
    let bodyBytes = 0;
    req.on("data", (chunk: Buffer) => {
      bodyBytes += chunk.length;
    });
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", bodyBytes });
      const reply = respond(req);
      res.writeHead(reply.status, reply.headers);
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, seen };
}

const JSON_REPLY = {
  status: 200,
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ results: [] }),
};

describe("web.ts lookups: read-only and public-only", () => {
  it("sends a user-configured local service one GET with no body", async () => {
    const service = await startRecordingServer(() => JSON_REPLY);

    await expect(
      fetchJson(`${service.origin}/search?q=weather&format=json`, { allowLocal: true }),
    ).resolves.toEqual({ results: [] });
    expect(service.seen).toEqual([
      { method: "GET", url: "/search?q=weather&format=json", bodyBytes: 0 },
    ]);
  });

  it("refuses to read a page on this computer, and the server hears nothing", async () => {
    const local = await startRecordingServer(() => ({
      status: 200,
      headers: { "content-type": "text/html" },
      body: "<html><body>local secret</body></html>",
    }));

    await expect(readWebPage(`${local.origin}/`)).rejects.toThrow(
      /not an ordinary public web address/,
    );
    await expect(readWebPage(`http://localhost:${new URL(local.origin).port}/`)).rejects.toThrow(
      /not an ordinary public web address/,
    );
    expect(local.seen).toEqual([]);
  });

  it("does not follow a local service's redirect to another local address", async () => {
    const target = await startRecordingServer(() => JSON_REPLY);
    const service = await startRecordingServer(() => ({
      status: 302,
      headers: { location: `${target.origin}/private` },
      body: "",
    }));

    await expect(fetchJson(`${service.origin}/search`, { allowLocal: true })).rejects.toThrow(
      /not an ordinary public web address/,
    );
    expect(service.seen.map((r) => r.method)).toEqual(["GET"]);
    expect(target.seen).toEqual([]);
  });
});
