import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createNetServer } from "node:net";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { assertFileMode } from "../helpers/assertions.ts";
import { runAstraCli, runNodeScript } from "./helpers/cliDriver.ts";
import { startIsolatedDaemon } from "./helpers/daemonDriver.ts";
import {
  findOpenExternalCallSites,
  inspectBrowserWindowConfigs,
  inspectPreloadBridges,
  inspectRendererHtmlCsp,
  inspectUpdateCheckPolicy,
} from "./helpers/electronInspect.ts";
import { hasBwrap, hasIpv6Loopback } from "./helpers/envCapabilities.ts";
import {
  createIsolatedE2eEnv,
  snapshotDataDir,
  type IsolatedE2eEnv,
} from "./helpers/envIsolation.ts";
import {
  createMcpHttpDriver,
  createMcpStdioDriver,
  createWyomingTcpDriver,
  generateMtlsFixtures,
  httpRequestRaw,
  httpsMtlsRequest,
  openSseClient,
  rawSocketHttp,
} from "./helpers/networkDrivers.ts";

const activeEnvs: IsolatedE2eEnv[] = [];

async function makeIsolatedEnv(name: string): Promise<IsolatedE2eEnv> {
  const env = await createIsolatedE2eEnv(name);
  activeEnvs.push(env);
  return env;
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop();
    if (env) {
      await env.dispose();
    }
  }
});

describe("E2E-M0 Opaque-Box Harness Sanity", () => {
  it("isolates temp env dirs and keeps ~/.local/share/{astra-navi,ai-chan} untouched", async () => {
    const env = await makeIsolatedEnv("sanity-isolation");

    await assertFileMode(env.root, 0o700);
    await assertFileMode(env.dataDir, 0o700);
    await assertFileMode(env.homeDir, 0o700);
    await assertFileMode(env.xdgDataHome, 0o700);
    await assertFileMode(env.xdgConfigHome, 0o700);
    await assertFileMode(env.xdgCacheHome, 0o700);

    const procEnv = env.env();
    expect(procEnv["ASTRA_NAVI_DATA_DIR"]).toBe(env.dataDir);
    expect(procEnv["AI_CHAN_DATA_DIR"]).toBe(env.dataDir);
    expect(procEnv["HOME"]).toBe(env.homeDir);
    expect(procEnv["XDG_DATA_HOME"]).toBe(env.xdgDataHome);
    expect(procEnv["XDG_RUNTIME_DIR"]).toBe(env.runtimeDir);

    // Depth-3 snapshot detection works inside temp dirs
    const snapRoot = join(env.tmpDir, "snap-root");
    const deepFile = join(snapRoot, "d0", "d1", "d2", "secret.db");
    await mkdir(join(snapRoot, "d0", "d1", "d2"), { recursive: true });
    await writeFile(deepFile, "initial", "utf8");
    const snapBefore = await snapshotDataDir(snapRoot);
    await writeFile(deepFile, "modified-payload", "utf8");
    const snapAfter = await snapshotDataDir(snapRoot);
    expect(snapBefore.entries.get("d0/d1/d2/secret.db")?.size).toBe(7);
    expect(snapAfter.entries.get("d0/d1/d2/secret.db")?.size).toBe(16);

    await env.assertRealUserDataUntouched();
    await env.dispose();
    await expect(stat(env.root)).rejects.toThrow();
  });

  it("executes Astra CLI via cliDriver, parses JSON results, and handles large stdin on early exit without EPIPE", async () => {
    const env = await makeIsolatedEnv("sanity-cli");
    const helpRes = await runAstraCli(env, ["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("Astra Navi CLI (astra)");

    const echoRes = await runNodeScript(env, "src/cli/index.ts", ["health", "--standalone", "--json"]);
    expect(echoRes.exitCode).toBe(0);
    const parsed = echoRes.json<{ ok?: boolean; via?: string }>();
    expect(parsed.ok).toBe(true);

    const fastExitScript = join(env.tmpDir, "fast-exit.mjs");
    await writeFile(fastExitScript, "process.exit(42);\n", "utf8");
    const epipeRes = await runNodeScript(env, fastExitScript, [], {
      stdin: "X".repeat(2 * 1024 * 1024),
    });
    expect(epipeRes.exitCode).toBe(42);
  });

  it("boots isolated subprocess AstraDaemon with zero listening TCP sockets and enforces IPC auth", async () => {
    const env = await makeIsolatedEnv("sanity-daemon");
    const daemon = await startIsolatedDaemon(env, { mode: "subprocess" });

    expect(daemon.mode).toBe("subprocess");
    expect(daemon.pid).not.toBe(process.pid);

    const health = await daemon.rpc<{ ok: boolean; pid: number }>("health");
    expect(health.ok).toBe(true);
    expect(health.pid).toBe(daemon.pid);

    let unauthorizedErr: unknown;
    try {
      await daemon.rpc("health", {}, "invalid-token");
    } catch (err) {
      unauthorizedErr = err;
    }
    expect(unauthorizedErr).toBeInstanceOf(Error);
    expect((unauthorizedErr as Error & { code?: unknown }).code).toBe(-32001);

    const listeners = await daemon.listListeningTcpSockets();
    expect(listeners).toEqual([]);

    await daemon.stop();
  });

  it("drives raw HTTP/Origin/Host, rawSocketHttp, SSE, MCP HTTP+stdio, mTLS, and Wyoming TCP framing", async () => {
    const env = await makeIsolatedEnv("sanity-net");

    // 1. Raw HTTP + Host/Origin + SSE + MCP HTTP
    let seenHost = "";
    let seenOrigin = "";
    const server = createHttpServer((req, res) => {
      if (req.url === "/echo-headers") {
        seenHost = String(req.headers.host ?? "");
        seenOrigin = String(req.headers.origin ?? "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ host: seenHost, origin: seenOrigin, auth: req.headers.authorization ?? null }));
        return;
      }
      if (req.url === "/sse") {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.write('event: ping\ndata: {"seq":1}\n\n');
        return;
      }
      if (req.url === "/sse-short") {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.end("event: only\ndata: done\n\n");
        return;
      }
      if (req.url === "/mcp-bad-sse" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.end("event: message\ndata: not-valid-json\n\n");
        return;
      }
      if (req.url === "/mcp-multiline-sse" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.end('event: message\ndata: {"a":\ndata: 1}\n\n');
        return;
      }
      if (req.url === "/mcp" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const reqBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method?: string };
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Mcp-Session-Id": "sess-sanity-1",
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: reqBody.id,
              result: { method: reqBody.method },
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    env.onDispose(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const rawRes = await httpRequestRaw<{ host: string; origin: string; auth: string | null }>(
      `${baseUrl}/echo-headers`,
      {
        headers: {
          Host: "evil.rebind.local:9999",
          Origin: "https://evil.example",
        },
        bearerToken: "tok-123",
      },
    );
    expect(rawRes.status).toBe(200);
    expect(rawRes.json()).toEqual({
      host: "evil.rebind.local:9999",
      origin: "https://evil.example",
      auth: "Bearer tok-123",
    });

    const sockRes = await rawSocketHttp(
      "127.0.0.1",
      addr.port,
      "GET /echo-headers HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    );
    expect(sockRes.status).toBe(200);
    expect(sockRes.body).toContain('"host":"127.0.0.1"');

    const sse = await openSseClient(`${baseUrl}/sse`);
    expect(sse.status).toBe(200);
    const ev = await sse.waitForEvent((e) => e.event === "ping");
    expect(ev.json<{ seq: number }>().seq).toBe(1);
    await sse.close();

    // SSE stream-end rejects waitForEvent immediately rather than hanging until timeoutMs
    const sseShort = await openSseClient(`${baseUrl}/sse-short`);
    expect(sseShort.status).toBe(200);
    const onlyEv = await sseShort.waitForEvent((e) => e.event === "only", 1_000);
    expect(onlyEv.data).toBe("done");
    const waitStartedAt = Date.now();
    await expect(sseShort.waitForEvent((e) => e.event === "never", 2_000)).rejects.toThrow(/closed/i);
    expect(Date.now() - waitStartedAt).toBeLessThan(1_000);
    await sseShort.close();

    const mcpHttp = createMcpHttpDriver(`${baseUrl}/mcp`, { bearerToken: "tok-mcp" });
    const initRes = await mcpHttp.initialize();
    expect(initRes.status).toBe(200);
    expect(initRes.sessionId).toBe("sess-sanity-1");
    await mcpHttp.close();

    const mcpBadSse = createMcpHttpDriver(`${baseUrl}/mcp-bad-sse`, { bearerToken: "tok-mcp" });
    const badSseRes = await mcpBadSse.rpc("tools/list");
    expect(badSseRes.body).toEqual({ raw: "not-valid-json" });
    await mcpBadSse.close();

    const mcpMultilineSse = createMcpHttpDriver(`${baseUrl}/mcp-multiline-sse`, {
      bearerToken: "tok-mcp",
    });
    const multilineSseRes = await mcpMultilineSse.rpc("tools/list");
    expect(multilineSseRes.body).toEqual({ a: 1 });
    await mcpMultilineSse.close();

    // 2. MCP stdio driver (+ immediate EOF rejection)
    const inStream = new PassThrough();
    const outStream = new PassThrough();
    inStream.on("data", (chunk: Buffer) => {
      const msg = JSON.parse(chunk.toString("utf8").trim()) as { id?: number; method?: string };
      if (msg.id !== undefined) {
        outStream.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true, method: msg.method } }) + "\n");
      }
    });
    const mcpStdio = createMcpStdioDriver(inStream, outStream);
    const stdioRes = await mcpStdio.rpc("tools/list");
    expect((stdioRes["result"] as { ok: boolean }).ok).toBe(true);
    mcpStdio.close();

    const eofInStream = new PassThrough();
    const eofOutStream = new PassThrough();
    const mcpStdioEof = createMcpStdioDriver(eofInStream, eofOutStream, 2_000);
    const eofStartedAt = Date.now();
    const eofPending = mcpStdioEof.rpc("never_replied");
    eofOutStream.end();
    await expect(eofPending).rejects.toThrow(/EOF|closed/i);
    expect(Date.now() - eofStartedAt).toBeLessThan(1_000);
    await expect(mcpStdioEof.rpc("after_eof")).rejects.toThrow(/closed/i);
    mcpStdioEof.close();

    // 3. mTLS fixtures + pinning (both httpsMtlsRequest and openSseClient)
    const fixtures = await generateMtlsFixtures(join(env.tmpDir, "mtls"));
    const tlsServer = createHttpsServer(
      {
        key: fixtures.serverKeyPem,
        cert: fixtures.serverCertPem,
        ca: fixtures.caCertPem,
        requestCert: true,
        rejectUnauthorized: true,
      },
      (req, res) => {
        if (req.url === "/sse") {
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
          res.end('event: pinned\ndata: {"ok":true}\n\n');
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ mtls: true }));
      },
    );
    await new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", () => resolve()));
    env.onDispose(
      () =>
        new Promise<void>((resolve) => {
          tlsServer.close(() => resolve());
        }),
    );
    const tlsAddr = tlsServer.address();
    if (!tlsAddr || typeof tlsAddr === "string") throw new Error("Expected TLS TCP address");

    const okMtls = await httpsMtlsRequest<{ mtls: boolean }>(
      `https://127.0.0.1:${tlsAddr.port}/`,
      {
        caPem: fixtures.caCertPem,
        certPem: fixtures.clientCertPem,
        keyPem: fixtures.clientKeyPem,
        expectedCertSha256: fixtures.serverCertSha256,
      },
    );
    expect(okMtls.status).toBe(200);
    expect(okMtls.json().mtls).toBe(true);

    await expect(
      httpsMtlsRequest(`https://127.0.0.1:${tlsAddr.port}/`, {
        caPem: fixtures.caCertPem,
        certPem: fixtures.untrustedCertPem,
        keyPem: fixtures.untrustedKeyPem,
      }),
    ).rejects.toThrow();

    const pinnedSse = await openSseClient(`https://127.0.0.1:${tlsAddr.port}/sse`, {
      caPem: fixtures.caCertPem,
      certPem: fixtures.clientCertPem,
      keyPem: fixtures.clientKeyPem,
      expectedCertSha256: fixtures.serverCertSha256,
    });
    const pinnedEv = await pinnedSse.waitForEvent((e) => e.event === "pinned", 1_000);
    expect(pinnedEv.json<{ ok: boolean }>().ok).toBe(true);
    await pinnedSse.close();

    await expect(
      openSseClient(`https://127.0.0.1:${tlsAddr.port}/sse`, {
        caPem: fixtures.caCertPem,
        certPem: fixtures.clientCertPem,
        keyPem: fixtures.clientKeyPem,
        expectedCertSha256: "00".repeat(32),
      }),
    ).rejects.toThrow(/fingerprint mismatch/i);

    // 4. Independent 3-stage Wyoming TCP framing + reconnect recovery after partial frame / pre-wait parse error
    let wyConnCount = 0;
    const wyomingEcho = createNetServer((conn) => {
      wyConnCount += 1;
      const connNo = wyConnCount;
      if (connNo === 4) {
        conn.write("NOT_VALID_JSON\n");
        return;
      }
      conn.once("data", () => {
        if (connNo === 2) {
          conn.write('{"type":"partial","data_length":20}\nhello');
          conn.destroy();
          return;
        }
        if (connNo === 3 || connNo === 5) {
          conn.write('{"type":"pong"}\n');
          return;
        }
        const dataBuf = Buffer.from(JSON.stringify({ text: "hello" }), "utf8");
        const payloadBuf = Buffer.from([1, 2, 3, 4]);
        const hdr = JSON.stringify({
          type: "info",
          version: "1.5.2",
          data_length: dataBuf.byteLength,
          payload_length: payloadBuf.byteLength,
        });
        conn.write(Buffer.concat([Buffer.from(`${hdr}\n`, "utf8"), dataBuf, payloadBuf]));
      });
    });
    await new Promise<void>((resolve) => wyomingEcho.listen(0, "127.0.0.1", () => resolve()));
    env.onDispose(
      () =>
        new Promise<void>((resolve) => {
          wyomingEcho.close(() => resolve());
        }),
    );
    const wyAddr = wyomingEcho.address();
    if (!wyAddr || typeof wyAddr === "string") throw new Error("Expected Wyoming TCP address");

    const wyDriver = createWyomingTcpDriver("127.0.0.1", wyAddr.port);
    env.onDispose(() => wyDriver.close());
    await wyDriver.connect();
    wyDriver.sendFrame({ type: "describe" });
    const frame = await wyDriver.nextFrame();
    expect(frame.type).toBe("info");
    expect(frame.version).toBe("1.5.2");
    expect(frame.data).toEqual({ text: "hello" });
    expect(frame.payload).toEqual(Buffer.from([1, 2, 3, 4]));
    await wyDriver.close();

    // Partial frame + disconnect, followed by clean reconnect
    await wyDriver.connect();
    wyDriver.sendFrame({ type: "ping" });
    await expect(wyDriver.nextFrame(1_000)).rejects.toThrow();
    await wyDriver.connect();
    wyDriver.sendFrame({ type: "ping" });
    const recoveredFrame = await wyDriver.nextFrame(1_000);
    expect(recoveredFrame.type).toBe("pong");
    await wyDriver.close();

    // Malformed JSON received BEFORE nextFrame() rejects immediately, then reconnect clears error
    await wyDriver.connect();
    await new Promise((r) => setTimeout(r, 40));
    const wyBadStartedAt = Date.now();
    await expect(wyDriver.nextFrame(1_000)).rejects.toThrow(SyntaxError);
    expect(Date.now() - wyBadStartedAt).toBeLessThan(500);
    await wyDriver.connect();
    wyDriver.sendFrame({ type: "ping" });
    const recoveredAfterParseErr = await wyDriver.nextFrame(1_000);
    expect(recoveredAfterParseErr.type).toBe("pong");
    await wyDriver.close();
  });

  it("inspects Electron BrowserWindows, preloads, CSPs, openExternal sites, and update policy headlessly", async () => {
    const windows = await inspectBrowserWindowConfigs();
    expect(windows).toHaveLength(4);
    for (const win of windows) {
      expect(win.contextIsolation).toBe(true);
      expect(win.sandbox).toBe(true);
      expect(win.nodeIntegration).toBe(false);
      expect(win.webSecurity).toBe(true);
      expect(win.hasWindowOpenDeny).toBe(true);
      expect(win.hasWillNavigateGuard).toBe(true);
    }
    const byName = new Map(windows.map((w) => [w.windowName, w]));
    expect(byName.get("main")?.preloadPath).toContain("../preload/index.cjs");
    expect(byName.get("settings")?.preloadPath).toContain("../preload/settings.cjs");
    expect(byName.get("workbench")?.preloadPath).toContain("../preload/workbench.cjs");
    expect(byName.get("browser")?.preloadPath).toBeNull();

    const preloads = await inspectPreloadBridges();
    expect(preloads).toHaveLength(3);
    for (const p of preloads) {
      expect(p.usesContextBridge).toBe(true);
      expect(p.exposesRawIpcRenderer).toBe(false);
      expect(p.exposesNodeGlobals).toBe(false);
      expect(p.exposedGlobals.length).toBeGreaterThan(0);
    }

    const indexCsp = await inspectRendererHtmlCsp("index");
    const settingsCsp = await inspectRendererHtmlCsp("settings");
    const workbenchCsp = await inspectRendererHtmlCsp("workbench");
    expect(indexCsp.directives["default-src"]).toEqual(["'self'"]);
    expect(settingsCsp.directives["default-src"]).toEqual(["'none'"]);
    expect(workbenchCsp.directives["default-src"]).toEqual(["'none'"]);

    const openSites = await findOpenExternalCallSites();
    expect(openSites.some((s) => s.file === "src/main/desktopIpc.ts")).toBe(true);

    const updateAudit = await inspectUpdateCheckPolicy();
    expect(updateAudit.hasPinnedReleasesApi).toBe(true);
    expect(updateAudit.blocksRedirects).toBe(true);
    expect(updateAudit.verifiesResponseOrigin).toBe(true);
    expect(updateAudit.enforcesResponseSizeCap).toBe(true);
    expect(updateAudit.sanitizesReleaseUrl).toBe(true);
    expect(updateAudit.downloadsOrExecutesBinaries).toBe(false);
    expect(updateAudit.electronBuilderConfigPresent).toBe(true);
  });

  it("probes host capabilities (bwrap and IPv6 loopback) with explicit reasons", async () => {
    const bwrap = await hasBwrap();
    expect(typeof bwrap.available).toBe("boolean");
    expect(bwrap.reason.length).toBeGreaterThan(0);

    const ipv6 = await hasIpv6Loopback();
    expect(typeof ipv6.available).toBe("boolean");
    expect(ipv6.reason.length).toBeGreaterThan(0);
  });
});
