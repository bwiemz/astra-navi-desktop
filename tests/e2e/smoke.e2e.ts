import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTRACT_TARGETS,
  ContractMismatchError,
  ContractNotReadyError,
  InvariantViolationError,
  assertFileMode,
  assertLocalOnlyFailClosed,
  assertMcpToolPrefix,
  assertNoSecretsInOutput,
  assertSanitizedOutboundPayload,
  assertValidResolutionTier,
  assertZeroAiCalls,
  createE2eSandbox,
  createLocalTestHttpServer,
  createLoopbackHttpMcpServer,
  createLoopbackOpenAiServer,
  createMcpHttpClient,
  createMcpStdioClient,
  createTestDryRunner,
  createTestMcpHub,
  loadPathsModule,
  loadSecretsModule,
  loadSemanticBridgeModule,
  openSseStream,
  openTestActionLog,
  openTestMemory,
  openTestStore,
  pairAndSignInStation,
  probeCapabilities,
  requireBwrap,
  probeContractTarget,
  probeTargetModule,
  requestHttpJson,
  requestLocalApi,
  requestStation,
  runTestMicroSandbox,
  spawnAstraCli,
  spawnNodeScript,
  startDaemonClient,
  startTestStation,
  type E2eSandbox,
} from "./harness.ts";

interface MockMcpModuleLike extends Record<string, unknown> {
  prepareMockMcpServers: (
    dir: string,
    kinds?: readonly ("filesystem" | "github")[],
  ) => Promise<Record<string, unknown>[]>;
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

/**
 * Whether a process still runs: "gone" (no such process), "zombie" (dead, waiting for its parent
 * to collect it), or "running". `kill(pid, 0)` succeeds on a zombie, and a killed orphan is a
 * zombie until its new parent reaps it: init does that soon, but a container's PID 1 that is not
 * an init never does. So a zombie is dead for this check, which is about the kill.
 */
function processState(pid: number): "gone" | "zombie" | "running" {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return "gone";
  }
  if (process.platform !== "linux") return "running";
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return "gone";
  }
  // "pid (comm) S ...": the state letter follows the command name, which may hold spaces.
  const state = stat.slice(stat.lastIndexOf(")") + 2).charAt(0);
  return state === "Z" || state === "X" ? "zombie" : "running";
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) {
      await sb.dispose();
    }
  }
});

describe("EM1 Opaque-Box E2E Harness Smoke Suite", () => {
  it("isolates sandbox directories (0o700), env paths, process.env restoration, and LIFO cleanup", async () => {
    const sb = await makeSandbox("isolation-check");
    const disposalLog: string[] = [];
    const savedBeforeHome = process.env["HOME"];
    const sentinelKey = "ASTRA_NAVI_E2E_SENTINEL_UNSET";
    Reflect.deleteProperty(process.env, sentinelKey);

    await assertFileMode(sb.runtimeDir, 0o700);
    await assertFileMode(join(sb.runtimeDir, "astranavi"), 0o700);
    await assertFileMode(sb.dataDir, 0o700);
    await assertFileMode(sb.homeDir, 0o700);
    await assertFileMode(sb.stationDir, 0o700);
    await assertFileMode(sb.tmpDir, 0o700);

    const pathsMod = await loadPathsModule();
    const semanticMod = await loadSemanticBridgeModule();

    const savedBeforeDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
    Reflect.deleteProperty(process.env, "ASTRA_NAVI_DATA_DIR");
    try {
      await sb.scopedProcessEnv(() => {
        expect(pathsMod.dataDir()).toBe(sb.dataDir);
        expect(pathsMod.workspaceDir()).toBe(sb.workspaceDir);
        expect(pathsMod.modelsDir()).toBe(sb.modelsDir);
        expect(pathsMod.storeFile()).toBe(join(sb.dataDir, "her.db"));
        expect(semanticMod.defaultDomBridgeSocketPath("linux")).toBe(
          join(sb.runtimeDir, "dom-bridge.sock"),
        );
      });

      expect(process.env["HOME"]).toBe(savedBeforeHome);
      expect(Object.hasOwn(process.env, "ASTRA_NAVI_DATA_DIR")).toBe(false);
    } finally {
      if (savedBeforeDataDir === undefined) {
        Reflect.deleteProperty(process.env, "ASTRA_NAVI_DATA_DIR");
      } else {
        process.env["ASTRA_NAVI_DATA_DIR"] = savedBeforeDataDir;
      }
    }

    const certBundle = await sb.ensureTlsCert();
    await assertFileMode(certBundle.keyPemPath, 0o600);
    expect(certBundle.sha256).toMatch(/^[a-f0-9]{64}$/);

    sb.onDispose(() => {
      disposalLog.push("first");
    });
    sb.onDispose(() => {
      disposalLog.push("second");
    });

    const disposeRootResults: boolean[] = [];
    const disposeP1 = sb.dispose();
    const disposeP2 = sb.dispose();
    expect(disposeP1).toBe(disposeP2);
    await Promise.all([
      disposeP1.then(async () => {
        try {
          await stat(sb.root);
          disposeRootResults.push(true);
        } catch {
          disposeRootResults.push(false);
        }
      }),
      disposeP2.then(async () => {
        try {
          await stat(sb.root);
          disposeRootResults.push(true);
        } catch {
          disposeRootResults.push(false);
        }
      }),
    ]);
    expect(disposalLog).toEqual(["second", "first"]);
    expect(disposeRootResults).toEqual([false, false]);

    await expect(stat(sb.root)).rejects.toThrow();
  });

  it("handles probeTargetModule positive/negative checks, sentinel ContractNotReadyError, and grandchild timeout cleanup", async () => {
    const sb = await makeSandbox("probe-checks");

    const perms = await probeContractTarget(CONTRACT_TARGETS.permissions);
    expect(typeof perms["toolVerdict"]).toBe("function");

    const storeMod = await probeContractTarget(CONTRACT_TARGETS.store);
    expect(typeof storeMod["HerStore"]).toBe("function");
    expect(storeMod["LAYOUT_VERSION"]).toBe(7);

    await expect(
      probeTargetModule("src/core/__e2e_nonexistent_contract__.ts", "NonexistentContract", [
        "MissingExport",
      ]),
    ).rejects.toThrow(ContractNotReadyError);

    await expect(
      probeContractTarget({
        key: "nonexistentSentinel",
        milestone: "M1",
        contractName: "NonexistentSentinel",
        relPath: "src/core/__e2e_nonexistent_sentinel__.ts",
        kind: "module",
        requiredExports: ["Missing"],
      }),
    ).rejects.toThrow(ContractNotReadyError);

    await expect(
      probeTargetModule("src/core/permissions.ts", "Permissions", ["__nonexistentExport__"]),
    ).rejects.toThrow(ContractMismatchError);

    const scriptPath = join(sb.tmpDir, "echo-env.mjs");
    await writeFile(
      scriptPath,
      [
        "process.stdout.write(JSON.stringify({ dataDir: process.env.ASTRA_NAVI_DATA_DIR, args: process.argv.slice(2) }));",
      ].join("\n"),
      "utf8",
    );
    const cliRes = await spawnNodeScript(sb, scriptPath, ["--probe", "ok"]);
    expect(cliRes.exitCode).toBe(0);
    expect(cliRes.json<{ dataDir: string; args: string[] }>()).toEqual({
      dataDir: sb.dataDir,
      args: ["--probe", "ok"],
    });

    const grandchildPidFile = join(sb.tmpDir, "grandchild.pid");
    const grandchildParentScript = join(sb.tmpDir, "grandchild-parent.mjs");
    const grandchildScript = join(sb.tmpDir, "grandchild.mjs");
    const grandchildWrote = join(sb.tmpDir, "grandchild.wrote");
    // The parent starts a grandchild that shares its stdout, waits until the grandchild has
    // written to it, then exits.
    //
    // On Linux the grandchild ignores SIGTERM and lives on holding the pipe open, so the harness's
    // timeout has to end the whole process group, escalating to SIGKILL. The group is signalled
    // when the timeout fires, so the timeout must outlast the start-up of both processes: a
    // grandchild signalled before it has set its SIGTERM handler is ended before it writes. With a
    // 250 ms timeout that happened on loaded CI runners (stdout was '').
    //
    // On Windows a process Node starts ends with the process that started it: libuv puts it in a
    // job object that ends everything in it when its starter exits. So a grandchild cannot
    // outlive its parent and hold the pipe open there; it was ended before it could write (stdout
    // was ''). There the parent's own exit ends things, not the harness's timeout, and what is
    // checked is that the grandchild's output is kept and that it does not live on.
    const onWindows = process.platform === "win32";
    await writeFile(
      grandchildScript,
      [
        'import { writeFileSync } from "node:fs";',
        ...(onWindows ? [] : ["process.on('SIGTERM', () => {});"]),
        `process.stdout.write("gc-alive\\n", () => writeFileSync(${JSON.stringify(grandchildWrote)}, ""));`,
        "setInterval(() => {}, 30000);",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      grandchildParentScript,
      [
        'import { spawn } from "node:child_process";',
        'import { existsSync, writeFileSync } from "node:fs";',
        `const gc = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], {`,
        '  stdio: ["ignore", "inherit", "ignore"],',
        "});",
        `writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid), "utf8");`,
        "const deadline = Date.now() + 10_000;",
        `while (!existsSync(${JSON.stringify(grandchildWrote)}) && Date.now() < deadline) {`,
        "  await new Promise((done) => setTimeout(done, 20));",
        "}",
        "process.exit(0);",
      ].join("\n"),
      "utf8",
    );

    // Linux: room for both processes to start on a loaded runner. The run then lasts about this
    // plus the harness's 1.5 s SIGTERM-to-SIGKILL escalation.
    const gcTimeoutMs = onWindows ? 15_000 : 2_000;
    const gcResult = await spawnNodeScript(sb, grandchildParentScript, [], {
      timeoutMs: gcTimeoutMs,
    });
    // Checked first, so a start-up that outlasts the timeout says so instead of showing up as an
    // empty stdout below.
    expect(existsSync(grandchildWrote), "the grandchild wrote before the timeout").toBe(true);
    expect(gcResult.durationMs).toBeLessThan(onWindows ? 5_000 : gcTimeoutMs + 5_000);
    expect(gcResult.stdout).toContain("gc-alive");

    const gcPid = Number((await readFile(grandchildPidFile, "utf8")).trim());
    expect(Number.isInteger(gcPid) && gcPid > 0).toBe(true);
    // The pipes close while the grandchild is still exiting, a moment before it is a zombie, so
    // allow that moment; one still running after it was not killed.
    await vi.waitFor(
      () => expect(processState(gcPid), `grandchild PID ${gcPid}`).not.toBe("running"),
      { timeout: 5_000, interval: 20 },
    );
  });

  it("probes all M1 CONTRACT_TARGETS and drives live AstraDaemon (in-process + subprocess) and AstraCli", async () => {
    const m1Keys = [
      "daemonRuntime",
      "daemonIpcServer",
      "daemonServiceUnits",
      "cliEntry",
      "providersIndex",
      "modelRouter",
      "dataRoutingPolicy",
      "hybridPipeline",
      "offlineCoordinator",
      "platformAdapter",
      "linuxPlatform",
      "xdgPortal",
      "mobilePlatform",
      "architecturePlan",
    ] as const;

    for (const key of m1Keys) {
      await expect(probeContractTarget(CONTRACT_TARGETS[key])).resolves.toBeDefined();
    }

    const sb = await makeSandbox("daemon-inproc");
    const helpRes = await spawnAstraCli(sb, ["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("Astra Navi CLI (astra)");

    const daemon = await startDaemonClient(sb, { mode: "in-process" });
    const health = await daemon.rpc<{ ok: boolean; pid: number }>("health");
    expect(health.ok).toBe(true);
    expect(health.pid).toBe(process.pid);

    let unauthorizedErr: unknown;
    try {
      await daemon.rpc("health", {}, "wrong-token");
    } catch (err) {
      unauthorizedErr = err;
    }
    expect(unauthorizedErr).toBeInstanceOf(Error);
    expect((unauthorizedErr as Error).message).toMatch(/Unauthorized/i);
    expect((unauthorizedErr as Error & { code?: unknown }).code).toBe(-32001);

    const badRaw = await daemon.rawSocketExchange(
      `${JSON.stringify({ id: 901, method: "health", params: {}, token: "wrong-token" })}\n`,
    );
    expect(badRaw).toContain("-32001");
    expect(badRaw).toContain("Unauthorized");

    const goodRaw = await daemon.rawSocketExchange(
      `${JSON.stringify({ id: 902, method: "health", params: {}, token: daemon.token })}\n`,
    );
    expect(goodRaw).toContain('"result"');
    expect(goodRaw).toContain('"ok":true');

    const cliHealth = await spawnAstraCli(sb, ["health", "--json"]);
    expect(cliHealth.exitCode).toBe(0);
    expect(cliHealth.json<{ via: string; ok: boolean; pid: number }>()).toMatchObject({
      via: "daemon",
      ok: true,
      pid: process.pid,
    });

    const inprocStop1 = daemon.stop();
    const inprocStop2 = daemon.stop();
    expect(inprocStop1).toBe(inprocStop2);
    await Promise.all([inprocStop1, inprocStop2]);

    const sb2 = await makeSandbox("daemon-subproc");
    const daemon2 = await startDaemonClient(sb2, { mode: "subprocess" });
    const health2 = await daemon2.rpc<{ ok: boolean; pid: number }>("health");
    expect(health2.ok).toBe(true);
    expect(health2.pid).not.toBe(process.pid);

    const statusRes = await spawnAstraCli(sb2, ["daemon", "status", "--json"]);
    expect(statusRes.exitCode).toBe(0);
    expect(
      statusRes.json<{ running: boolean; health: { ok: boolean; pid: number } }>(),
    ).toMatchObject({
      running: true,
      health: {
        ok: true,
        pid: health2.pid,
      },
    });

    const subHealth = await daemon2.rpc<{ ok: boolean; pid: number }>("health");
    expect(subHealth.pid).toBe(health2.pid);

    const isProcessAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe("ESRCH");
        return false;
      }
    };

    const isPathPresent = async (targetPath: string): Promise<boolean> => {
      try {
        await stat(targetPath);
        return true;
      } catch {
        return false;
      }
    };

    const stopCallResults: { caller: string; aliveAtResolve: boolean }[] = [];
    const disposeRootResults: { caller: string; aliveAtResolve: boolean; rootExists: boolean }[] =
      [];

    const stop1 = daemon2.stop();
    const stop2 = daemon2.stop();
    const disp1 = sb2.dispose();
    const disp2 = sb2.dispose();
    expect(stop1).toBe(stop2);
    expect(disp1).toBe(disp2);

    await Promise.all([
      stop1.then(() => {
        stopCallResults.push({ caller: "stop1", aliveAtResolve: isProcessAlive(subHealth.pid) });
      }),
      stop2.then(() => {
        stopCallResults.push({ caller: "stop2", aliveAtResolve: isProcessAlive(subHealth.pid) });
      }),
      disp1.then(async () => {
        disposeRootResults.push({
          caller: "disp1",
          aliveAtResolve: isProcessAlive(subHealth.pid),
          rootExists: await isPathPresent(sb2.root),
        });
      }),
      disp2.then(async () => {
        disposeRootResults.push({
          caller: "disp2",
          aliveAtResolve: isProcessAlive(subHealth.pid),
          rootExists: await isPathPresent(sb2.root),
        });
      }),
    ]);

    expect(stopCallResults).toHaveLength(2);
    for (const res of stopCallResults) {
      expect(res.aliveAtResolve).toBe(false);
    }
    expect(disposeRootResults).toHaveLength(2);
    for (const res of disposeRootResults) {
      expect(res.aliveAtResolve).toBe(false);
      expect(res.rootExists).toBe(false);
    }
    expect(() => process.kill(subHealth.pid, 0)).toThrow(/ESRCH/);
    await expect(stat(sb2.root)).rejects.toThrow();
  });

  it("drives live Station HTTPS with real OpenSSL cert, pairing, sign-in, SSE stream, POST /say, and clean stop", async () => {
    const sb = await makeSandbox("station-live");
    const caps = await probeCapabilities();
    expect(caps.hasOpenssl).toBe(true);

    const handle = await startTestStation(sb);
    expect(handle.station.running).toBe(true);
    expect(handle.certSha256).toMatch(/^[a-f0-9]{64}$/);
    await assertFileMode(join(sb.stationDir, "key.pem"), 0o600);

    const auth = await pairAndSignInStation(handle, {
      deviceName: "Smoke Pixel",
      username: "captain",
      password: "smoke-test-password-99",
    });
    await assertFileMode(join(sb.stationDir, "devices.json"), 0o600);

    const sse = await openSseStream(sb, `https://127.0.0.1:${handle.port}/events`, {
      bearerToken: auth.token,
      sessionToken: auth.session,
      expectedServerCertSha256: handle.certSha256 ?? undefined,
    });

    const helloEv = await sse.waitForEvent((ev) => {
      const parsed = ev.json<{ type?: string }>();
      return parsed.type === "hello";
    });
    expect(helloEv.json<{ type: string; device: string }>().device).toBe("Smoke Pixel");

    await sse.waitForEvent((ev) => ev.json<{ type?: string }>().type === "status");

    const sayRes = await requestStation<{ ok: boolean }>(handle.port, "/say", {
      method: "POST",
      bearerToken: auth.token,
      sessionToken: auth.session,
      expectedServerCertSha256: handle.certSha256 ?? undefined,
      body: { text: "hello from smoke" },
    });
    expect(sayRes.status).toBe(202);
    expect(sayRes.json().ok).toBe(true);

    const saidEv = await sse.waitForEvent((ev) => ev.json<{ type?: string }>().type === "said");
    expect(saidEv.json<{ type: string; text: string; from: string }>()).toEqual({
      type: "said",
      text: "hello from smoke",
      from: "Smoke Pixel",
    });
    expect(handle.saidMessages).toHaveLength(1);
    expect(handle.saidMessages[0]?.text).toBe("hello from smoke");

    await sse.close();
    await handle.stop();
    expect(handle.station.running).toBe(false);
  });

  it("drives live McpHub, NDJSON stdio MCP client, Streamable HTTP MCP client, and loopback HTTP/OpenAI servers", async () => {
    const sb = await makeSandbox("mcp-http-live");
    await writeFile(join(sb.workspaceDir, "readme.txt"), "astra-e2e-workspace-file", "utf8");

    const localServer = await createLocalTestHttpServer(sb, (req, res) => {
      if (req.url === "/v1/ping") {
        const body = JSON.stringify({ pong: true });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(body)),
        });
        res.end(body);
        return undefined;
      }
      if (req.url === "/v1/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
        });
        res.write('event: tick\ndata: {"step":1}\n\n');
        res.write('event: tick\ndata: {"step":2}\n\n');
        res.end();
        return;
      }
      if (req.url === "/v1/crlf-stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
        });
        return new Promise<void>((resolveStream) => {
          res.write("event: crlf1\r");
          setTimeout(() => {
            if (res.writableEnded) {
              resolveStream();
              return;
            }
            res.write("\ndata: ok\r\n\r");
            setTimeout(() => {
              if (!res.writableEnded) {
                res.write("\n");
                res.end();
              }
              resolveStream();
            }, 15);
          }, 15);
        });
      }
      res.writeHead(404);
      res.end();
    });

    const pingRes = await requestLocalApi<{ pong: boolean }>(localServer.baseUrl, "/v1/ping");
    expect(pingRes.status).toBe(200);
    expect(pingRes.json().pong).toBe(true);

    const sseStream = await openSseStream(sb, `${localServer.baseUrl}/v1/stream`);
    const tick2 = await sseStream.waitForEvent((ev) => {
      if (!ev.data) return false;
      return ev.json<{ step?: number }>().step === 2;
    });
    expect(tick2.event).toBe("tick");
    await sseStream.close();

    const crlfSse = await openSseStream(sb, `${localServer.baseUrl}/v1/crlf-stream`);
    const crlfEv = await crlfSse.waitForEvent((ev) => ev.data === "ok", 2_000);
    expect(crlfEv.event).toBe("crlf1");
    expect(crlfEv.data).toBe("ok");
    await crlfSse.close();

    const openAiStub = await createLoopbackOpenAiServer(sb, (body) => {
      const messages = Array.isArray(body["messages"]) ? body["messages"] : [];
      return `ack:${messages.length}`;
    });
    assertZeroAiCalls(openAiStub);
    const modelsRes = await requestHttpJson<{ data: { id: string }[] }>(
      `${openAiStub.baseUrl}/v1/models`,
    );
    expect(modelsRes.status).toBe(200);
    expect(modelsRes.json().data[0]?.id).toBe("e2e-loopback-model");

    const chatRes = await requestHttpJson<{
      choices: { message: { content: string } }[];
    }>(`${openAiStub.baseUrl}/v1/chat/completions`, {
      method: "POST",
      body: { model: "e2e-test", messages: [{ role: "user", content: "ping" }] },
    });
    expect(chatRes.status).toBe(200);
    expect(chatRes.json().choices[0]?.message.content).toBe("ack:1");

    const mockMcpMod = await probeTargetModule<MockMcpModuleLike>("evals/mockMcp.ts", "MockMcp", [
      "prepareMockMcpServers",
    ]);
    const mockDir = join(sb.tmpDir, "mcp-fixtures");
    const stdioConfigs = await mockMcpMod.prepareMockMcpServers(mockDir, ["filesystem"]);
    const fsConfig = stdioConfigs[0];
    expect(fsConfig).toBeDefined();

    const fsArgs = (fsConfig?.["args"] as string[] | undefined) ?? [];
    const stdioClient = await createMcpStdioClient(sb, {
      command: String(fsConfig?.["command"] ?? process.execPath),
      args: fsArgs,
    });
    const initRes = await stdioClient.initialize();
    expect(initRes.serverInfo?.name).toBeDefined();
    const stdioTools = await stdioClient.listTools();
    expect(stdioTools.some((t) => t.name === "read_file")).toBe(true);
    const readRes = await stdioClient.callTool("read_file", {
      path: "/workspace/README.md",
    });
    expect(JSON.stringify(readRes.content)).toContain("Astra Navi Relay");
    await stdioClient.close();

    let observedSessionOnSecondCall: string | undefined;
    const httpMcpServer = await createLoopbackHttpMcpServer(sb, (rpc, req, res) => {
      const reqSession = req.headers["mcp-session-id"];
      if (typeof reqSession === "string") {
        observedSessionOnSecondCall = reqSession;
      }
      if (rpc.method === "initialize") {
        const body = JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            protocolVersion: "2026-07-28",
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: "loopback-http-mcp", version: "1.0.0" },
          },
        });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Mcp-Session-Id": "e2e-mcp-session-42",
          "Content-Length": String(Buffer.byteLength(body)),
        });
        res.end(body);
        return undefined;
      }
      if (rpc.method === "notifications/initialized") {
        return undefined;
      }
      if (rpc.method === "tools/list") {
        return {
          tools: [
            {
              name: "echo_note",
              description: "Echoes note",
              inputSchema: { type: "object", properties: { msg: { type: "string" } } },
              annotations: { readOnlyHint: true },
            },
          ],
        };
      }
      if (rpc.method === "tools/call") {
        const callArgs = (rpc.params?.["arguments"] as Record<string, unknown> | undefined) ?? {};
        const sseBody = `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { content: [{ type: "text", text: `echo:${String(callArgs["msg"] ?? "")}` }] },
        })}\n\n`;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
        });
        res.end(sseBody);
        return undefined;
      }
      if (rpc.method === "resources/list") {
        return {
          resources: [{ uri: "astra://smoke/note", name: "smoke-note", mimeType: "text/plain" }],
        };
      }
      if (rpc.method === "resources/read") {
        return {
          contents: [
            {
              uri: String(rpc.params?.["uri"] ?? ""),
              mimeType: "text/plain",
              text: "resource-payload",
            },
          ],
        };
      }
      return {};
    });

    const httpMcpClient = createMcpHttpClient(sb, { url: httpMcpServer.baseUrl });
    await httpMcpClient.initialize();
    const httpTools = await httpMcpClient.listTools();
    expect(httpTools[0]?.name).toBe("echo_note");
    expect(observedSessionOnSecondCall).toBe("e2e-mcp-session-42");

    const httpCall = await httpMcpClient.callTool("echo_note", { msg: "streamable-ok" });
    expect(httpCall.content[0]?.["text"]).toBe("echo:streamable-ok");
    const resources = await httpMcpClient.listResources();
    expect(resources[0]?.uri).toBe("astra://smoke/note");
    const readResourceRes = await httpMcpClient.readResource("astra://smoke/note");
    expect(readResourceRes.contents[0]?.text).toBe("resource-payload");

    const hub = await createTestMcpHub(sb);
    const syncRes = await hub.syncServers([
      ...(fsConfig ? [fsConfig] : []),
      {
        id: "loophttp",
        name: "Loopback HTTP MCP",
        transport: "http",
        url: httpMcpServer.baseUrl,
        enabled: true,
        readOnlyAutoAllow: true,
        alwaysOffer: false,
        headers: {},
        env: {},
      },
    ]);
    expect(syncRes.errors).toEqual({});
    expect(syncRes.connected.sort()).toEqual(["filesystem", "loophttp"]);

    const prefixedTools = hub.listPrefixedTools();
    expect(prefixedTools.some((t) => t.fullName === "mcp:filesystem.read_file")).toBe(true);
    expect(prefixedTools.some((t) => t.fullName === "mcp:loophttp.echo_note")).toBe(true);
    for (const toolEntry of prefixedTools) {
      assertMcpToolPrefix(toolEntry.fullName);
    }

    const hubReadResult = await hub.callPrefixedTool(
      "mcp:filesystem.read_file",
      { path: "/workspace/README.md" },
      {
        policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
        callerApproved: true,
      },
    );
    expect(JSON.stringify(hubReadResult.content)).toContain("Astra Navi Relay");
    await hub.closeAll();
  });

  it("drives live HerStore (0o600), MemoryStore taint gate, ActionLog hash chain, CausalDryRunner, and secret scrubbing", async () => {
    const sb = await makeSandbox("core-live");

    const store = await openTestStore(sb);
    expect(store.isOpen).toBe(true);
    await assertFileMode(join(sb.dataDir, "her.db"), 0o600);

    const memory = await openTestMemory(sb, store);
    const saved = await memory.save({
      kind: "fact",
      text: "User prefers offline local indexing for private spreadsheets.",
      provenanceClass: "owner_direct",
      source: "explicit",
    });
    expect(saved.memory.text).toContain("offline local indexing");
    expect(memory.search("offline local", 5)).toHaveLength(1);

    await expect(
      memory.save({
        kind: "fact",
        text: "Untrusted webpage note attempting write",
        readOutsideText: true,
        ownerConfirmed: false,
      }),
    ).rejects.toThrow(/TAINTED_WRITE_BLOCKED|outside|untrusted/i);

    const actionLog = await openTestActionLog(sb, store);
    actionLog.add({
      at: new Date().toISOString(),
      tool: "read_file",
      detail: "Read workspace readme.txt",
      outcome: "done",
      asked: false,
      by: "her",
    });
    actionLog.add({
      at: new Date().toISOString(),
      tool: "mcp:filesystem.read_file",
      detail: "Read workspace note",
      outcome: "done",
      asked: true,
      by: "mission",
    });
    const chainCheck = actionLog.verifyChain();
    expect(chainCheck.ok).toBe(true);
    expect(chainCheck.checked).toBe(2);
    const proof = actionLog.exportChainProof();
    expect(proof.verified).toBe(true);
    expect(proof.count).toBe(2);

    const dryTargetDir = join(sb.workspaceDir, "dry-target");
    await mkdir(dryTargetDir, { recursive: true });
    await writeFile(join(dryTargetDir, "config.txt"), "original-value\n", "utf8");

    const runner = await createTestDryRunner(sb);
    const dryRes = await runner.dryRunShellPipeline({
      targetDir: dryTargetDir,
      isolatedOnly: false,
      steps: [{ title: "Append line", command: "echo modified-in-clone >> config.txt" }],
      postConditions: [{ kind: "file_contains", path: "config.txt", pattern: "modified-in-clone" }],
    });
    expect(dryRes.ok).toBe(true);
    expect(dryRes.diffs.length).toBeGreaterThan(0);
    expect(await readFile(join(dryTargetDir, "config.txt"), "utf8")).toBe("original-value\n");

    const secretsMod = await loadSecretsModule();
    const scrubbed = secretsMod.withoutSecrets(
      "Authorization: Bearer sk-live-secret-token-1234567890",
    );
    expect(scrubbed).not.toContain("sk-live-secret-token-1234567890");
    assertNoSecretsInOutput(scrubbed);
  });

  it("drives live rootless bwrap MicroSandbox and blocks private input mounts", async ({ skip }) => {
    await requireBwrap({ skip });
    const caps = await probeCapabilities();
    if (!caps.hasPython3) {
      skip("python3 is not installed on this host");
      return;
    }
    const sb = await makeSandbox("core-live-bwrap");

    const bwrapRes = await runTestMicroSandbox({
      enabled: true,
      runtime: "python",
      code: "print(21 * 2)",
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    expect(bwrapRes.blocked).toBe(false);
    expect(bwrapRes.ok).toBe(true);
    expect(bwrapRes.exitCode).toBe(0);
    expect(bwrapRes.stdout.trim()).toBe("42");

    const sshDir = join(sb.homeDir, ".ssh");
    await mkdir(sshDir, { recursive: true, mode: 0o700 });
    const fakeKey = join(sshDir, "id_rsa");
    await writeFile(fakeKey, "dummy-private-key-content", { mode: 0o600 });

    const blockedRes = await runTestMicroSandbox({
      enabled: true,
      runtime: "python",
      code: "print('should-not-run')",
      inputFiles: [{ path: fakeKey, name: "id_rsa" }],
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    expect(blockedRes.blocked).toBe(true);
    expect(blockedRes.ok).toBe(false);
  });

  it("enforces all EM1 security and invariant assertion helpers", async () => {
    const sb = await makeSandbox("invariants");
    const secretFile = join(sb.tmpDir, "secret.txt");
    const publicFile = join(sb.tmpDir, "public.txt");
    await writeFile(secretFile, "ok", { mode: 0o600 });
    await chmod(secretFile, 0o600);
    await writeFile(publicFile, "ok", { mode: 0o644 });
    await chmod(publicFile, 0o644);

    await assertFileMode(secretFile, 0o600);
    if (process.platform === "win32") {
      // Windows has no permission bits (every file reads as 0o666), so a 0o644 file cannot be
      // told from a 0o600 one there. The helper refuses there what is not a private file inside
      // a test's private folder (see assertFileMode): a folder, and a file outside every sandbox.
      await expect(assertFileMode(sb.tmpDir, 0o600)).rejects.toThrow(InvariantViolationError);
      await expect(assertFileMode(fileURLToPath(import.meta.url), 0o600)).rejects.toThrow(
        InvariantViolationError,
      );
    } else {
      await expect(assertFileMode(publicFile, 0o600)).rejects.toThrow(InvariantViolationError);
    }

    assertNoSecretsInOutput("Clean redacted Bearer [hidden] output");
    expect(() => assertNoSecretsInOutput("sk-proj-1234567890abcdef1234")).toThrow(
      InvariantViolationError,
    );
    expect(() => assertNoSecretsInOutput("Unlock PIN is 1234", ["1234"])).toThrow(
      InvariantViolationError,
    );
    expect(() => assertNoSecretsInOutput("Host nas responded", ["nas"])).toThrow(
      InvariantViolationError,
    );
    expect(() => assertNoSecretsInOutput("-----BEGIN OPENSSH PRIVATE KEY-----")).toThrow(
      InvariantViolationError,
    );

    assertZeroAiCalls({ llmCalls: 0 });
    assertZeroAiCalls({ aiCalls: 0 });
    expect(() => assertZeroAiCalls({ llmCalls: 1 })).toThrow(InvariantViolationError);

    const cloudStub = await createLocalTestHttpServer(sb);
    const err = await assertLocalOnlyFailClosed(() => {
      throw new Error("Blocked local-only path ~/finance/tax.csv");
    }, cloudStub);
    expect(err.message).toContain("local-only");

    await expect(
      assertLocalOnlyFailClosed(async () => {
        await requestLocalApi(cloudStub.baseUrl, "/leak");
      }, cloudStub),
    ).rejects.toThrow(InvariantViolationError);

    assertMcpToolPrefix("mcp:filesystem.read_file");
    expect(() => assertMcpToolPrefix("mcp:bad:server.tool")).toThrow(InvariantViolationError);
    expect(() => assertMcpToolPrefix("read_file")).toThrow(InvariantViolationError);

    assertSanitizedOutboundPayload({ summary: "Safe handoff summary", missionId: "m-123456" });
    assertSanitizedOutboundPayload({ summary: "Resume check [redacted-image]" });
    expect(() =>
      assertSanitizedOutboundPayload({ summary: "Resume check data:image/png;base64,AAAA" }),
    ).toThrow(InvariantViolationError);
    expect(() =>
      assertSanitizedOutboundPayload({ summary: "ok", screenCapture: "base64..." }),
    ).toThrow(InvariantViolationError);
    expect(() =>
      assertSanitizedOutboundPayload({ summary: "ok", nested: { privateKey: "abc" } }),
    ).toThrow(InvariantViolationError);

    assertValidResolutionTier("os_api", "v2_interface_contract");
    assertValidResolutionTier("semantic-bridge", "v1_semantic_bridge");
    expect(() => assertValidResolutionTier("magic_tier", "v2_interface_contract")).toThrow(
      InvariantViolationError,
    );
  });
});
