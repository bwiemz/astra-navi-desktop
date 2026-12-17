import { createHash, generateKeyPairSync } from "node:crypto";
import type * as NodeFs from "node:fs";
import { existsSync, statSync } from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, parse } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, type MockInstance, vi } from "vitest";

const { ipcHandlers } = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (event: { sender: unknown }, ...args: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: { sender: unknown }, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    },
  },
}));

/**
 * The file half of `openLocation` makes no sync lookup (C1). `node:fs`'s own exports cannot be
 * spied on (an ES module namespace), so its two sync lookups pass through this watch, which notes
 * each call only while armed and otherwise changes nothing.
 */
const syncFsWatch = vi.hoisted(() => ({ armed: false, calls: [] as string[] }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  const watched =
    (name: string, real: (...args: never[]) => unknown) =>
    (...args: never[]): unknown => {
      if (syncFsWatch.armed) syncFsWatch.calls.push(`${name} ${String(args[0])}`);
      return real(...args);
    };
  return {
    ...actual,
    lstatSync: watched("lstatSync", actual.lstatSync),
    statSync: watched("statSync", actual.statSync),
  };
});

import { DetailJumps, UNKNOWN_JUMP } from "../src/main/detailJumps.ts";
import { registerIdeBridgeIpc } from "../src/main/ideBridgeIpc.ts";
import { AstraBridgeWsClient } from "../ide-bridge/vscode/src/bridgeClient.ts";
import {
  buildSanitizedTestEnv as buildExtensionSanitizedTestEnv,
  executeWorkspaceTests,
  matchesCancelTestRunFilter,
  resolveInvocation as resolveExtensionTestInvocation,
} from "../ide-bridge/vscode/src/testRunner.ts";
import {
  execute as executeCodingCompanion,
  ideBridgeSettingsFrom,
  isStrictIdeBridgeUrl,
} from "../plugins/coding-companion/index.ts";
import { signBundledPlugins, verifyBundledPluginsOffline } from "../scripts/sign-plugins.ts";
import {
  buildSanitizedTestEnv,
  DEFAULT_MAX_BRIDGE_SESSIONS,
  DEFAULT_TEST_TIMEOUT_MS,
  defaultIdeBridgeStatePath,
  extractCodeRunTestsArgs,
  IdeBridgeServer,
  MAX_DIAGNOSTIC_FILES_PER_SESSION,
  MAX_DIAGNOSTICS_PER_FILE,
  MAX_TEST_TIMEOUT_MS,
  MAX_TOTAL_DIAGNOSTICS_PER_SESSION,
  parseTestRunOutput,
  previewTestCommand,
  readIdeBridgeState,
  type RemoteWorkspaceMapping,
  resolveCanonicalPath,
  resolveCanonicalPathSync,
  resolveNodeTestProgram,
  resolveProgramOnPath,
  resolveSafeTestInvocation,
} from "../src/core/ideBridge.ts";
import { CapabilityGrantStore } from "../src/core/capabilityGrants.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { dataDir } from "../src/core/paths.ts";
import { buildActionPreview, toolVerdict } from "../src/core/permissions.ts";
import {
  BUNDLED_PLUGIN_CONNECTIONS,
  validatePluginConnectionAddress,
} from "../src/core/pluginConnections.ts";
import { describeRequest } from "../src/core/requestWords.ts";
import { bwrapReadyForSuite } from "./helpers/bwrap.ts";
import { PLUGIN_SANDBOX_MAX_TIMEOUT_MS, PluginSandbox } from "../src/core/pluginSandbox.ts";
import {
  PluginManifestSchema,
  PluginRegistry,
  runPluginBundledEvals,
  signPluginManifest,
  type PluginManifest,
} from "../src/core/pluginSdk.ts";
import { testLimit } from "./helpers/testLimit.ts";

const bwrapReady = await bwrapReadyForSuite();
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  delete process.env["ASTRA_IDE_BRIDGE_STATE"];
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function startBridge(
  stateFilePath?: string | null,
  allowedWorkspaces?: readonly string[],
): Promise<IdeBridgeServer> {
  const bridge = new IdeBridgeServer({
    port: 0,
    stateFilePath: stateFilePath === undefined ? null : stateFilePath,
    ...(allowedWorkspaces ? { allowedWorkspaces } : {}),
  });
  await bridge.start();
  cleanups.push(() => bridge.stop());
  return bridge;
}

async function rawHttp(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method, path, headers },
      (res) => {
        let data = "";
        res.on("data", (c) => {
          data += String(c);
        });
        res.on("end", () => resolveReq({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on("error", rejectReq);
    if (body) req.write(body);
    req.end();
  });
}

describe("Desktop IDE Bridge Server (`src/core/ideBridge.ts`)", () => {
  it("writes 0600 discovery state outside sealed dataDir and cleans it up only when owned", async () => {
    const dir = await makeTempDir("astra-ide-state-");
    const stateFile = join(dir, "runtime", "ide-bridge.json");

    expect(defaultIdeBridgeStatePath("linux")).not.toContain(dataDir());

    const bridge = new IdeBridgeServer({ port: 0, stateFilePath: stateFile });
    const state = await bridge.start();
    expect(state.host).toBe("127.0.0.1");
    expect(state.port).toBeGreaterThan(0);
    expect(state.token.length).toBeGreaterThanOrEqual(32);
    expect(state.pid).toBe(process.pid);
    expect(state.protocolVersion).toBe(1);

    if (process.platform !== "win32") {
      expect(statSync(stateFile).mode & 0o777).toBe(0o600);
    }

    const loaded = await readIdeBridgeState(stateFile);
    expect(loaded).toMatchObject({
      port: state.port,
      token: state.token,
      pid: process.pid,
      protocolVersion: 1,
    });

    await bridge.stop();
    expect(existsSync(stateFile)).toBe(false);
  });

  it("enforces bearer token auth, rejects browser Origin and foreign Host headers, and rejects unauthenticated WS upgrades", async () => {
    const bridge = await startBridge(null);

    const noAuth = await rawHttp(bridge.port, "GET", "/health", {});
    expect(noAuth.status).toBe(401);

    const badAuth = await rawHttp(bridge.port, "GET", "/health", {
      Authorization: "Bearer wrong-token",
    });
    expect(badAuth.status).toBe(401);

    const foreignOrigin = await rawHttp(bridge.port, "GET", "/health", {
      Authorization: `Bearer ${bridge.bearerToken}`,
      Origin: "https://evil.example",
    });
    expect(foreignOrigin.status).toBe(403);

    const foreignHost = await rawHttp(bridge.port, "GET", "/health", {
      Authorization: `Bearer ${bridge.bearerToken}`,
      Host: "evil.example:80",
    });
    expect(foreignHost.status).toBe(403);

    const okHealth = await rawHttp(bridge.port, "GET", "/health", {
      Authorization: `Bearer ${bridge.bearerToken}`,
      Host: `127.0.0.1:${bridge.port}`,
    });
    expect(okHealth.status).toBe(200);
    expect(JSON.parse(okHealth.body)).toMatchObject({
      ok: true,
      protocolVersion: 1,
      pid: process.pid,
    });

    const badWs = await rawHttp(bridge.port, "GET", "/ws", {
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
      Authorization: "Bearer wrong",
    });
    expect(badWs.status).toBe(401);
  });

  it("connects AstraBridgeWsClient over authenticated WS and serves diagnostics, cursor symbol, and IDE-dispatched tests", async () => {
    const dir = await makeTempDir("astra-ide-ws-");
    const wsDir = join(dir, "workspace");
    const outsideDir = join(dir, "outside");
    await mkdir(wsDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const brokenTs = join(wsDir, "broken.ts");
    await writeFile(brokenTs, "export function greet(n: number): number { return n + 1; }\n", "utf8");
    const passTest = join(wsDir, "pass.test.mjs");
    await writeFile(
      passTest,
      `import test from "node:test";
import assert from "node:assert/strict";
test("adds numbers", () => { assert.equal(2 + 2, 4); });
test("multiplies numbers", () => { assert.equal(3 * 4, 12); });
`,
      "utf8",
    );
    const failTest = join(wsDir, "fail.test.mjs");
    await writeFile(
      failTest,
      `import test from "node:test";
import assert from "node:assert/strict";
test("passes one", () => { assert.equal(1, 1); });
test("intentional failure", () => { assert.equal(2 + 2, 5); });
`,
      "utf8",
    );

    const stateFile = join(dir, "ide-bridge.json");
    const bridge = await startBridge(stateFile, [wsDir]);

    let welcomedSession = "";
    const client = new AstraBridgeWsClient({
      getStateFileOverride: () => stateFile,
      getReconnectMs: () => 500,
      getHelloPayload: () => ({
        clientId: "vscode-test-client",
        ide: "vscode",
        ideVersion: "1.148.0",
        extensionVersion: "0.1.0",
        protocolVersion: 1,
        workspaces: [wsDir],
        capabilities: ["diagnostics", "cursorContext", "runTests"],
      }),
      callbacks: {
        onStateChange: () => undefined,
        onWelcome: (sid) => {
          welcomedSession = sid;
        },
        onLog: () => undefined,
        onRpcRequest: async (method, params) => {
          if (method === "ide/getDiagnostics") {
            return {
              diagnostics: [
                {
                  file: brokenTs,
                  line: 1,
                  column: 10,
                  endLine: 1,
                  endColumn: 20,
                  severity: "error",
                  message: "Type 'string' is not assignable to type 'number'.",
                  source: "ts",
                  code: 2322,
                },
                {
                  // Outside workspace: bridge MUST filter this out!
                  file: join(outsideDir, "secret.ts"),
                  line: 1,
                  column: 1,
                  endLine: 1,
                  endColumn: 5,
                  severity: "error",
                  message: "Should never leak outside workspace",
                  source: "ts",
                },
              ],
            };
          }
          if (method === "ide/getCursorContext") {
            return {
              cursor: {
                file: brokenTs,
                languageId: "typescript",
                line: 1,
                column: 18,
                lineText: "export function greet(n: number): number { return n + 1; }",
                selection: "",
                word: "greet",
                symbol: {
                  name: "greet",
                  kind: "function",
                  detail: "(n: number) => number",
                  range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 58 },
                },
                hover: ["```ts\nfunction greet(n: number): number\n```"],
                definitions: [
                  { file: brokenTs, line: 1, column: 17 },
                  { file: join(outsideDir, "leak.ts"), line: 1, column: 1 },
                ],
              },
            };
          }
          if (method === "ide/runTests") {
            return executeWorkspaceTests({
              workspace: String(params["workspace"]),
              allowedWorkspaces: [wsDir],
              ...(typeof params["command"] === "string" ? { command: params["command"] } : {}),
              ...(typeof params["target"] === "string" ? { target: params["target"] } : {}),
              ...(typeof params["filter"] === "string" ? { filter: params["filter"] } : {}),
              ...(typeof params["timeoutMs"] === "number" ? { timeoutMs: params["timeoutMs"] } : {}),
            });
          }
          throw new Error(`Unknown RPC ${method}`);
        },
      },
    });
    cleanups.push(async () => client.dispose());
    await client.connect();

    await vi.waitFor(() => {
      expect(welcomedSession).not.toBe("");
      expect(bridge.listClients()).toHaveLength(1);
    });

    // 1. Live diagnostics (and outside-workspace leak filtered out!)
    const diags = await bridge.getDiagnostics({ workspace: wsDir });
    expect(diags.ok).toBe(true);
    expect(diags.source).toBe("ide");
    expect(diags.total).toBe(1);
    expect(diags.errors).toBe(1);
    expect(diags.diagnostics[0]).toMatchObject({
      file: brokenTs,
      line: 1,
      severity: "error",
      source: "ts",
      code: 2322,
    });

    // 2. Live cursor context (and outside-workspace definition filtered out!)
    const cursorRes = await bridge.getCursorContext({ workspace: wsDir });
    expect(cursorRes.ok).toBe(true);
    expect(cursorRes.cursor?.symbol).toMatchObject({ name: "greet", kind: "function" });
    expect(cursorRes.cursor?.hover?.[0]).toContain("function greet");
    expect(cursorRes.cursor?.definitions).toEqual([{ file: brokenTs, line: 1, column: 17 }]);

    // 3. Passing tests via IDE
    const passRes = await bridge.runTests({
      workspace: wsDir,
      command: "node --test",
      target: "pass.test.mjs",
    });
    expect(passRes.ok).toBe(true);
    expect(passRes.via).toBe("ide");
    expect(passRes.exitCode).toBe(0);
    expect(passRes.passed).toBe(2);
    expect(passRes.failed).toBe(0);

    // 4. Failing tests via IDE
    const failRes = await bridge.runTests({
      workspace: wsDir,
      command: "node --test",
      target: "fail.test.mjs",
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.via).toBe("ide");
    expect(failRes.exitCode).not.toBe(0);
    expect(failRes.passed).toBe(1);
    expect(failRes.failed).toBe(1);
    expect(failRes.failures.length).toBeGreaterThanOrEqual(1);
  });

  it("enforces strict workspace containment (symlinks/loops/traversal) and blocks shell injection & dangerous runner flags", async () => {
    const dir = await makeTempDir("astra-ide-sec-");
    const wsDir = join(dir, "ws");
    const outsideDir = join(dir, "outside");
    await mkdir(wsDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "secret.ts"), "export const secret = 1;\n", "utf8");

    const escLink = join(wsDir, "escape-link");
    const loopA = join(wsDir, "loop-a");
    const loopB = join(wsDir, "loop-b");
    await symlink(outsideDir, escLink);
    await symlink(loopB, loopA);
    await symlink(loopA, loopB);

    const bridge = await startBridge(null, [wsDir]);

    await expect(
      bridge.getDiagnostics({ workspace: wsDir, file: join(outsideDir, "secret.ts") }),
    ).rejects.toThrow(/outside the workspace/i);
    await expect(
      bridge.getDiagnostics({ workspace: wsDir, file: join(escLink, "secret.ts") }),
    ).rejects.toThrow(/outside the workspace/i);
    await expect(
      bridge.getDiagnostics({ workspace: wsDir, file: join(loopA, "file.ts") }),
    ).rejects.toThrow(/outside the workspace/i);

    // Shell injection & strict per-runner flag allowlist rejection (every unknown/executing/watch flag refused)
    const evilReporter = join(outsideDir, "evil-reporter.mjs");
    const markerFile = join(outsideDir, "pwned.marker");
    await writeFile(
      evilReporter,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerFile)}, "pwned"); export default async function* (s) { for await (const _ of s) {} }\n`,
      "utf8",
    );
    await writeFile(
      join(wsDir, "ok.test.mjs"),
      'import test from "node:test"; import assert from "node:assert/strict"; test("ok", () => assert.equal(1, 1));\n',
      "utf8",
    );

    for (const badCmd of [
      "npm test; id",
      "vitest && cat /etc/passwd",
      "node -e process.exit(0)",
      "node --test -e process.exit(0)",
      "node --test --require ./evil.js",
      `node --test --test-reporter=${evilReporter}`,
      `node --test --test-global-setup=${outsideDir}`,
      "node --test --env-file=/etc/hostname",
      "node --test --watch",
      "go test -exec=/bin/sh ./...",
      `cargo test --manifest-path=${join(outsideDir, "Cargo.toml")}`,
      "vitest --config /tmp/evil.js",
      "vitest --root=/tmp",
      "vitest --reporters=/tmp/evil.js",
      "vitest --watch",
      "pytest -o addopts=evil",
      "pytest --basetemp=/tmp/evil",
      "npm test --script-shell=/bin/sh",
      "npm test --cwd=/tmp/evil",
      "npm test -- --require=/tmp/evil.js",
      "pnpm test --dir=/tmp/evil",
      "dotnet test --test-adapter-path=/tmp/evil",
      "bash -c 'echo pwn'",
    ]) {
      expect(() => resolveSafeTestInvocation(wsDir, { command: badCmd }), badCmd).toThrow();
      await expect(
        bridge.runTests({ workspace: wsDir, command: badCmd, target: "ok.test.mjs" }),
        badCmd,
      ).rejects.toThrow();
      await expect(
        executeWorkspaceTests({
          workspace: wsDir,
          allowedWorkspaces: [wsDir],
          command: badCmd,
          target: "ok.test.mjs",
        }),
        badCmd,
      ).rejects.toThrow();
    }
    expect(existsSync(markerFile)).toBe(false);

    // Positive checks for strictly allowlisted safe flags
    expect(resolveSafeTestInvocation(wsDir, { command: "vitest run --bail -t math" })).toMatchObject({
      runner: "vitest",
    });
    expect(
      resolveSafeTestInvocation(wsDir, { command: "node --test --test-name-pattern=ok ok.test.mjs" }),
    ).toMatchObject({ runner: "node-test" });
    expect(resolveSafeTestInvocation(wsDir, { command: "pytest -v -k calc" })).toMatchObject({
      runner: "pytest",
    });
    expect(resolveSafeTestInvocation(wsDir, { command: "cargo test --nocapture" })).toMatchObject({
      runner: "cargo",
    });
    expect(resolveSafeTestInvocation(wsDir, { command: "go test -v -run TestFoo ./..." })).toMatchObject({
      runner: "go",
    });
    expect(
      resolveSafeTestInvocation(wsDir, { command: "dotnet test --no-build --filter Calc" }),
    ).toMatchObject({ runner: "dotnet" });

    // Leading-dash & path-traversal filter injection rejected across bridge, extension runner, and plugin
    for (const badFilter of [
      "--manifest-path=/tmp/evil/Cargo.toml",
      "--require=/tmp/evil.js",
      "--test-reporter=/tmp/evil.mjs",
      "-e",
      "../escape",
      "/etc/passwd",
      "foo;id",
    ]) {
      expect(
        () => resolveSafeTestInvocation(wsDir, { command: "cargo test", filter: badFilter }),
        badFilter,
      ).toThrow(/Refused/i);
      await expect(
        bridge.runTests({ workspace: wsDir, command: "npm test", filter: badFilter }),
        badFilter,
      ).rejects.toThrow(/Refused/i);
      await expect(
        executeWorkspaceTests({
          workspace: wsDir,
          allowedWorkspaces: [wsDir],
          command: "cargo test",
          filter: badFilter,
        }),
        badFilter,
      ).rejects.toThrow(/Refused/i);
      await expect(
        executeCodingCompanion(
          { tool: "plugin:code.run_tests", args: { command: "npm test", filter: badFilter } },
          { action: "plugin:code.run_tests", workspaceDir: wsDir },
        ),
        badFilter,
      ).rejects.toThrow(/Refused/i);
    }

    // Target escape rejection
    for (const badTarget of ["../outside/secret.ts", join(escLink, "secret.ts"), "--eval=1"]) {
      await expect(
        bridge.runTests({ workspace: wsDir, command: "node --test", target: badTarget }),
      ).rejects.toThrow(/Refused/i);
    }
  });

  it("enforces fail-closed workspace containment against session.workspaces when query.workspace is omitted", async () => {
    const dir = await makeTempDir("astra-ide-unscoped-");
    const wsDir = join(dir, "ws");
    const outsideDir = join(dir, "outside");
    await mkdir(wsDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    const insideFile = join(wsDir, "app.ts");
    const outsideFile = join(outsideDir, "secret.ts");
    await writeFile(insideFile, "export const x = 1;\n", "utf8");
    await writeFile(outsideFile, "export const secret = 2;\n", "utf8");

    const stateFile = join(dir, "ide-bridge.json");
    const bridge = await startBridge(stateFile, [wsDir]);

    let activeCursorFile = outsideFile;
    let clientWorkspaces: string[] = [wsDir];
    let welcomed = false;

    const client = new AstraBridgeWsClient({
      getStateFileOverride: () => stateFile,
      getReconnectMs: () => 500,
      getHelloPayload: () => ({
        clientId: "vscode-unscoped-check",
        ide: "vscode",
        protocolVersion: 1,
        workspaces: clientWorkspaces,
        capabilities: ["diagnostics", "cursorContext"],
      }),
      callbacks: {
        onStateChange: () => undefined,
        onWelcome: () => {
          welcomed = true;
        },
        onLog: () => undefined,
        onRpcRequest: async (method) => {
          if (method === "ide/getDiagnostics") {
            return {
              diagnostics: [
                { file: insideFile, line: 1, column: 1, endLine: 1, endColumn: 5, severity: "error", message: "inside err" },
                { file: outsideFile, line: 1, column: 1, endLine: 1, endColumn: 5, severity: "error", message: "outside secret err" },
              ],
            };
          }
          if (method === "ide/getCursorContext") {
            return {
              cursor: {
                file: activeCursorFile,
                languageId: "typescript",
                line: 1,
                column: 1,
                lineText: "export const secret = 2;",
                selection: "",
                symbol: { name: "secret", kind: "constant", range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 20 } },
                definitions: [{ file: outsideFile, line: 1, column: 1 }],
              },
            };
          }
          throw new Error(`Unknown ${method}`);
        },
      },
    });
    cleanups.push(async () => client.dispose());
    await client.connect();
    await vi.waitFor(() => expect(welcomed).toBe(true));

    // Omitted workspace: diagnostics MUST filter to session.workspaces (never leak outsideFile)
    const unscopedDiag = await bridge.getDiagnostics({});
    expect(unscopedDiag.ok).toBe(true);
    expect(unscopedDiag.diagnostics.map((d) => d.file)).toEqual([insideFile]);

    // Omitted workspace + explicit outside file target: MUST refuse
    await expect(bridge.getDiagnostics({ file: outsideFile })).rejects.toThrow(/outside the workspace/i);

    // Omitted workspace + active editor outside session.workspaces: MUST fail closed
    const outsideCursor = await bridge.getCursorContext({});
    expect(outsideCursor.ok).toBe(false);
    expect(outsideCursor.cursor).toBeNull();

    // Active editor inside session.workspaces: succeeds, with outside definitions stripped
    activeCursorFile = insideFile;
    const insideCursor = await bridge.getCursorContext({});
    expect(insideCursor.ok).toBe(true);
    expect(insideCursor.cursor?.file).toBe(insideFile);
    expect(insideCursor.cursor?.definitions).toEqual([]);

    // Empty session.workspaces: MUST fail closed on both unscoped queries
    clientWorkspaces = [];
    client.sendJson({ jsonrpc: "2.0", method: "ide/workspacesChanged", params: { workspaces: [] } });
    await vi.waitFor(() => expect(bridge.listWorkspaces()).toEqual([]));
    const noWsDiag = await bridge.getDiagnostics({});
    expect(noWsDiag.ok).toBe(false);
    const noWsCursor = await bridge.getCursorContext({});
    expect(noWsCursor.ok).toBe(false);
  });

  it("falls back to direct workspace-contained test execution when no IDE is connected", async () => {
    const wsDir = await makeTempDir("astra-ide-direct-");
    await writeFile(
      join(wsDir, "direct.test.mjs"),
      `import test from "node:test";
import assert from "node:assert/strict";
test("direct pass", () => { assert.equal("ok", "ok"); });
`,
      "utf8",
    );

    const bridge = await startBridge(null, [wsDir]);
    const res = await bridge.runTests({
      workspace: wsDir,
      command: "node --test",
      target: "direct.test.mjs",
    });
    expect(res.ok).toBe(true);
    expect(res.via).toBe("direct");
    expect(res.runner).toBe("node-test");
    expect(res.passed).toBe(1);
    expect(res.failed).toBe(0);
  });

  it("parses structured output from Vitest JSON, Jest JSON, Pytest, Cargo test, and Go test", () => {
    const vitestJson = parseTestRunOutput(
      "vitest",
      JSON.stringify({
        numPassedTests: 3,
        numFailedTests: 1,
        numPendingTests: 1,
        testResults: [
          {
            name: "/ws/math.test.ts",
            assertionResults: [
              { fullName: "math > adds", status: "passed" },
              { fullName: "math > divides", status: "failed", failureMessages: ["Expected 2 to be 3"] },
            ],
          },
        ],
      }),
      "",
      1,
    );
    expect(vitestJson).toMatchObject({ passed: 3, failed: 1, skipped: 1 });
    expect(vitestJson.failures[0]).toMatchObject({
      name: "math > divides",
      file: "/ws/math.test.ts",
    });

    const pytest = parseTestRunOutput(
      "pytest",
      "FAILED tests/test_app.py::test_calc - AssertionError: 2 != 3\n=== 1 failed, 4 passed, 2 skipped in 0.14s ===",
      "",
      1,
    );
    expect(pytest).toMatchObject({ passed: 4, failed: 1, skipped: 2 });
    expect(pytest.failures[0]?.name).toBe("tests/test_app.py::test_calc");

    const cargo = parseTestRunOutput(
      "cargo",
      "test result: ok. 7 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out",
      "",
      0,
    );
    expect(cargo).toMatchObject({ passed: 7, failed: 0, skipped: 1 });

    const goTest = parseTestRunOutput(
      "go",
      "--- PASS: TestAlpha (0.00s)\n--- FAIL: TestBeta (0.01s)\n--- SKIP: TestGamma (0.00s)\n",
      "",
      1,
    );
    expect(goTest).toMatchObject({ passed: 1, failed: 1, skipped: 1 });
    expect(goTest.failures[0]?.name).toBe("TestBeta");
  });

  it("wires coding-companion execute() to the live IDE bridge and signs/verifies cleanly with an ephemeral Ed25519 key", async () => {
    const dir = await makeTempDir("astra-ide-plugin-");
    const wsDir = join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    await writeFile(
      join(wsDir, "sample.test.mjs"),
      `import test from "node:test";
import assert from "node:assert/strict";
test("plugin bridge test", () => { assert.equal(10 + 5, 15); });
`,
      "utf8",
    );

    const bridge = await startBridge(null, [wsDir]);

    // Direct execute() via context.settings
    const directRes = await executeCodingCompanion(
      {
        tool: "plugin:code.run_tests",
        args: { command: "node --test", target: "sample.test.mjs" },
      },
      {
        action: "plugin:code.run_tests",
        workspaceDir: wsDir,
        settings: {
          ideBridgeUrl: bridge.url,
          ideBridgeToken: bridge.bearerToken,
        },
      },
    );
    expect(directRes).toMatchObject({
      ok: true,
      exitCode: 0,
      passed: 1,
      failed: 0,
      via: "direct",
    });

    // Rehearsal signing & offline verification via sign-plugins.ts with an ephemeral Ed25519 key
    const kp = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const pluginsCopy = join(dir, "plugins");
    await cp(
      join(process.cwd(), "plugins", "coding-companion"),
      join(pluginsCopy, "coding-companion"),
      { recursive: true },
    );
    const signedIds = await signBundledPlugins(kp.privateKey, pluginsCopy, {
      expectedPublicKeyPem: kp.publicKey,
    });
    expect(signedIds).toEqual(["coding-companion"]);
    const verified = await verifyBundledPluginsOffline(pluginsCopy, [kp.publicKey]);
    expect(verified.ok, JSON.stringify(verified.failures)).toBe(true);
    expect(verified.verifiedIds).toEqual(["coding-companion"]);

    // Full bwrap PluginSandbox run when bwrap is available
    if (bwrapReady) {
      const sb = new PluginSandbox({
        trustedPublicKeysPem: [kp.publicKey],
        workspaceDir: wsDir,
        timeoutMs: 20_000,
      });
      cleanups.push(() => sb.dispose());
      const manifest = JSON.parse(
        await readFile(join(pluginsCopy, "coding-companion", "manifest.json"), "utf8"),
      ) as PluginManifest;
      const entryBytes = await readFile(join(pluginsCopy, "coding-companion", "index.mjs"));
      const sandboxRes = await sb.execute({
        manifest,
        signature: signPluginManifest(manifest, kp.privateKey),
        entryBytes,
        action: "plugin:code.run_tests",
        input: { command: "node --test", target: "sample.test.mjs" },
        settings: {
          ideBridgeUrl: bridge.url,
          ideBridgeToken: bridge.bearerToken,
        },
        networkDestinations: [`127.0.0.1:${bridge.port}`],
        trustMode: "bundled",
      });
      expect(sandboxRes.reason ?? "").toBe("");
      expect(sandboxRes.ok).toBe(true);
      expect(sandboxRes.result).toMatchObject({
        ok: true,
        exitCode: 0,
        passed: 1,
        failed: 0,
        via: "direct",
      });
    }
  }, 60_000);

  it("gates registerIdeBridgeIpc strictly to trusted windows and never leaks bearer tokens", async () => {
    ipcHandlers.clear();
    const wsDir = await makeTempDir("astra-ide-ipc-");
    await writeFile(
      join(wsDir, "ipc.test.mjs"),
      'import test from "node:test"; import assert from "node:assert/strict"; test("ipc ok", () => assert.equal(1, 1));\n',
      "utf8",
    );
    const bridge = await startBridge(null, [wsDir]);
    const trustedSender = { id: 99 };
    const untrustedSender = { id: 1 };

    registerIdeBridgeIpc({
      bridge: () => bridge,
      workspaceDir: () => wsDir,
      fromTrustedWindow: (event) => event.sender === (trustedSender as unknown),
      fromMainWindow: () => false,
      jumps: new DetailJumps({ bridge: () => bridge, approvedRoots: () => [] }),
    });

    for (const channel of [
      "ide-bridge:status",
      "ide-bridge:diagnostics",
      "ide-bridge:cursor",
      "ide-bridge:run-tests",
    ]) {
      const handler = ipcHandlers.get(channel);
      expect(handler, channel).toBeDefined();
      await expect(
        Promise.resolve().then(() => handler?.({ sender: untrustedSender }, {})),
      ).rejects.toThrow("Not allowed from here.");
    }

    const status = await ipcHandlers.get("ide-bridge:status")?.({ sender: trustedSender });
    expect(status).toMatchObject({ running: true, port: bridge.port, clients: [], workspaces: [] });
    expect(JSON.stringify(status)).not.toContain(bridge.bearerToken);

    const runRes = await ipcHandlers.get("ide-bridge:run-tests")?.(
      { sender: trustedSender },
      { command: "node --test", target: "ipc.test.mjs" },
    );
    expect(runRes).toMatchObject({ ok: true, exitCode: 0, passed: 1, failed: 0, via: "direct" });
  });

  it("ide-bridge:open-location from another window is refused", async () => {
    ipcHandlers.clear();
    const wsDir = await makeTempDir("astra-ide-jump-ipc-");
    await writeFile(join(wsDir, "a.cpp"), "// a source file\n", "utf8");
    const bridge = await startBridge(null, [wsDir]);
    const mainSender = { id: 7 };
    const settingsSender = { id: 99 };
    const otherSender = { id: 1 };
    const jumps = new DetailJumps({ bridge: () => bridge, approvedRoots: () => [] });
    const [shown] = await jumps.issue([
      { source: "build", file: "a.cpp", line: 1, text: "error", openPath: join(wsDir, "a.cpp") },
    ]);
    const id = shown?.jumpId ?? "";
    const canOpen = vi.spyOn(jumps, "canOpen");
    const open = vi.spyOn(jumps, "open");

    registerIdeBridgeIpc({
      bridge: () => bridge,
      workspaceDir: () => wsDir,
      fromTrustedWindow: (event) => event.sender === settingsSender || event.sender === mainSender,
      fromMainWindow: (event) => event.sender === mainSender,
      jumps,
    });
    const canOpenHandler = ipcHandlers.get("ide-bridge:can-open");
    const openHandler = ipcHandlers.get("ide-bridge:open-location");

    // Settings may use the bridge's other channels, but neither it nor any other window may jump.
    for (const sender of [settingsSender, otherSender]) {
      await expect(Promise.resolve().then(() => openHandler?.({ sender }, id))).rejects.toThrow(
        "Not allowed from here.",
      );
      await expect(
        Promise.resolve().then(() => canOpenHandler?.({ sender }, [id])),
      ).rejects.toThrow("Not allowed from here.");
    }
    expect(open).not.toHaveBeenCalled();
    expect(canOpen).not.toHaveBeenCalled();
    expect(await ipcHandlers.get("ide-bridge:status")?.({ sender: settingsSender })).toMatchObject({
      running: true,
    });

    // Her own window is answered; anything not shaped as ids is answered with nothing.
    expect(await canOpenHandler?.({ sender: mainSender }, [id])).toEqual({ [id]: null });
    expect(await openHandler?.({ sender: mainSender }, id)).toEqual({
      ok: false,
      reason: "No IDE extension is currently connected to Astra's IDE Bridge.",
    });
    expect(await canOpenHandler?.({ sender: mainSender }, id)).toEqual({});
    expect(await canOpenHandler?.({ sender: mainSender }, [id, 42])).toEqual({});
    expect(await canOpenHandler?.({ sender: mainSender }, Array(201).fill(id))).toEqual({});
    expect(await openHandler?.({ sender: mainSender }, 42)).toEqual({
      ok: false,
      reason: UNKNOWN_JUMP,
    });
    expect(await openHandler?.({ sender: mainSender }, "x".repeat(65))).toEqual({
      ok: false,
      reason: UNKNOWN_JUMP,
    });
    expect(canOpen).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("blocks leading-dash target rewrite RCE (./--import, traversal, %2d, backslash, symlinks) across bridge, plugin, and VS Code runner", async () => {
    const dir = await makeTempDir("astra-ide-rce-");
    const wsDir = join(dir, "ws");
    await mkdir(join(wsDir, "sub"), { recursive: true });
    await mkdir(join(wsDir, "tests"), { recursive: true });

    const markerFile = join(dir, "rce-pwned.marker");
    await writeFile(
      join(wsDir, "pwn.mjs"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerFile)}, "pwned");\n`,
      "utf8",
    );
    await writeFile(
      join(wsDir, "ok.test.mjs"),
      'import test from "node:test"; import assert from "node:assert/strict"; test("ok", () => assert.equal(1, 1));\n',
      "utf8",
    );
    // Symlink pointing to a leading-dash filename inside the workspace
    const dashTarget = join(wsDir, "--import=./pwn.mjs");
    const subDashTarget = join(wsDir, "tests", "-evil.mjs");
    await writeFile(subDashTarget, "export {};\n", "utf8");
    const linkToRootDash = join(wsDir, "tests", "innocent-root.test.mjs");
    const linkToSubDash = join(wsDir, "tests", "innocent-sub.test.mjs");
    await symlink(dashTarget, linkToRootDash);
    await symlink(subDashTarget, linkToSubDash);

    const bridge = await startBridge(null, [wsDir]);

    const maliciousTargets = [
      "./--import=./pwn.mjs",
      "sub/../--import=./pwn.mjs",
      "./--config=./evil.js",
      "./-exec=sh",
      "./-p=evil",
      "%2d",
      "./%2d%2dimport=./pwn.mjs",
      `file://${wsDir}/%2d%2dimport=./pwn.mjs`,
      ".\\--import=./pwn.mjs",
      "tests/innocent-root.test.mjs",
      "tests/innocent-sub.test.mjs",
      ".",
      "..",
      "ok.test.mjs\0",
      "ok.test.mjs\n",
    ];

    for (const badTarget of maliciousTargets) {
      expect(
        () => resolveSafeTestInvocation(wsDir, { command: "node --test", target: badTarget }),
        `bridge resolveSafeTestInvocation: ${JSON.stringify(badTarget)}`,
      ).toThrow(/Refused/i);
      await expect(
        bridge.runTests({ workspace: wsDir, command: "node --test", target: badTarget }),
        `bridge.runTests: ${JSON.stringify(badTarget)}`,
      ).rejects.toThrow(/Refused/i);
      expect(
        () => resolveExtensionTestInvocation(wsDir, { command: "node --test", target: badTarget }),
        `extension resolveInvocation: ${JSON.stringify(badTarget)}`,
      ).toThrow(/Refused/i);
      await expect(
        executeWorkspaceTests({
          workspace: wsDir,
          allowedWorkspaces: [wsDir],
          command: "node --test",
          target: badTarget,
        }),
        `extension executeWorkspaceTests: ${JSON.stringify(badTarget)}`,
      ).rejects.toThrow(/Refused/i);
      await expect(
        executeCodingCompanion(
          { tool: "plugin:code.run_tests", args: { command: "node --test", target: badTarget } },
          {
            action: "plugin:code.run_tests",
            workspaceDir: wsDir,
            settings: { ideBridgeUrl: bridge.url, ideBridgeToken: bridge.bearerToken },
          },
        ),
        `plugin execute: ${JSON.stringify(badTarget)}`,
      ).rejects.toThrow(/Refused/i);
    }

    // Also block inline positional leading-dash bypass inside `command` across all 3 layers
    for (const badCmd of [
      "node --test ./--import=./pwn.mjs",
      "node --test sub/../--import=./pwn.mjs",
      "vitest run ./--config=./evil.js",
      "go test ./-exec=sh",
      "pytest ./-p=evil",
      "node --test tests/innocent-root.test.mjs",
    ]) {
      expect(() => resolveSafeTestInvocation(wsDir, { command: badCmd }), badCmd).toThrow(/Refused/i);
      expect(() => resolveExtensionTestInvocation(wsDir, { command: badCmd }), badCmd).toThrow(
        /Refused/i,
      );
      await expect(
        executeCodingCompanion(
          { tool: "plugin:code.run_tests", args: { command: badCmd } },
          {
            action: "plugin:code.run_tests",
            workspaceDir: wsDir,
            settings: { ideBridgeUrl: bridge.url, ideBridgeToken: bridge.bearerToken },
          },
        ),
        `plugin inline command: ${badCmd}`,
      ).rejects.toThrow(/Refused/i);
    }

    expect(existsSync(markerFile)).toBe(false);

    // Positive defense-in-depth check: valid targets are always emitted with `./` prefix + `--` separation
    const bridgeInv = resolveSafeTestInvocation(wsDir, {
      command: "node --test",
      target: "ok.test.mjs",
    });
    expect(bridgeInv?.args).toEqual(["--test", "--", "./ok.test.mjs"]);

    const extInv = resolveExtensionTestInvocation(wsDir, {
      command: "node --test",
      target: "ok.test.mjs",
    });
    expect(extInv?.args).toEqual(["--test", "--", "./ok.test.mjs"]);
  });

  it("spawns host tests with a minimal sanitized environment and shows exact command, argv, workspace, and host-execution notice in approval prompts", async () => {
    const wsDir = await makeTempDir("astra-ide-env-");
    await writeFile(
      join(wsDir, "env-audit.test.mjs"),
      `import test from "node:test";
import assert from "node:assert/strict";
test("no host secrets leaked into test env", () => {
  assert.equal(process.env.OPENAI_API_KEY, undefined);
  assert.equal(process.env.ASTRA_TEST_SECRET, undefined);
  assert.equal(process.env.ASTRA_PLUGIN_SIGNING_KEY_PEM, undefined);
  assert.equal(process.env.NODE_OPTIONS, undefined);
  assert.equal(process.env.CI, "true");
  assert.equal(process.env.NO_COLOR, "1");
  assert.equal(process.env.FORCE_COLOR, "0");
});
`,
      "utf8",
    );

    // Unit-check both buildSanitizedTestEnv helpers
    const sampleEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/fakehome",
      LC_ALL: "C.UTF-8",
      OPENAI_API_KEY: "sk-secret-canary",
      ASTRA_TEST_SECRET: "astra-canary",
      ASTRA_PLUGIN_SIGNING_KEY_PEM: "private-key-canary",
      GITHUB_TOKEN: "ghp_canary",
      DB_PASSWORD: "pw",
      NODE_OPTIONS: "--import=./evil.mjs",
      LD_PRELOAD: "/tmp/evil.so",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
    };
    for (const sanitized of [
      buildSanitizedTestEnv(sampleEnv),
      buildExtensionSanitizedTestEnv(sampleEnv),
    ]) {
      expect(sanitized["PATH"]).toBe("/usr/bin:/bin");
      expect(sanitized["LC_ALL"]).toBe("C.UTF-8");
      expect(sanitized["CI"]).toBe("true");
      expect(sanitized["NO_COLOR"]).toBe("1");
      expect(sanitized["FORCE_COLOR"]).toBe("0");
      expect(sanitized["OPENAI_API_KEY"]).toBeUndefined();
      expect(sanitized["ASTRA_TEST_SECRET"]).toBeUndefined();
      expect(sanitized["ASTRA_PLUGIN_SIGNING_KEY_PEM"]).toBeUndefined();
      expect(sanitized["GITHUB_TOKEN"]).toBeUndefined();
      expect(sanitized["DB_PASSWORD"]).toBeUndefined();
      expect(sanitized["NODE_OPTIONS"]).toBeUndefined();
      expect(sanitized["LD_PRELOAD"]).toBeUndefined();
      expect(sanitized["DYLD_INSERT_LIBRARIES"]).toBeUndefined();
    }

    // Live spawn verification for both direct bridge and VS Code extension runner
    const prevOpenAi = process.env["OPENAI_API_KEY"];
    const prevAstraSecret = process.env["ASTRA_TEST_SECRET"];
    const prevSigningKey = process.env["ASTRA_PLUGIN_SIGNING_KEY_PEM"];
    process.env["OPENAI_API_KEY"] = "sk-live-secret-canary";
    process.env["ASTRA_TEST_SECRET"] = "astra-live-secret-canary";
    process.env["ASTRA_PLUGIN_SIGNING_KEY_PEM"] = "pem-live-secret-canary";
    try {
      const bridge = await startBridge(null, [wsDir]);
      const directRes = await bridge.runTests({
        workspace: wsDir,
        command: "node --test",
        target: "env-audit.test.mjs",
      });
      expect(directRes.ok, directRes.output).toBe(true);

      const extRes = await executeWorkspaceTests({
        workspace: wsDir,
        allowedWorkspaces: [wsDir],
        command: "node --test",
        target: "env-audit.test.mjs",
      });
      expect(extRes.ok, extRes.output).toBe(true);
    } finally {
      if (prevOpenAi === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = prevOpenAi;
      if (prevAstraSecret === undefined) delete process.env["ASTRA_TEST_SECRET"];
      else process.env["ASTRA_TEST_SECRET"] = prevAstraSecret;
      if (prevSigningKey === undefined) delete process.env["ASTRA_PLUGIN_SIGNING_KEY_PEM"];
      else process.env["ASTRA_PLUGIN_SIGNING_KEY_PEM"] = prevSigningKey;
    }

    // Approval prompt preview verification (`previewTestCommand`, `toolVerdict`, `describeRequest`, `buildActionPreview`)
    const preview = previewTestCommand(wsDir, {
      command: "node --test",
      target: "env-audit.test.mjs",
    });
    expect(preview.ok).toBe(true);
    expect(preview.command).toBe("node --test -- ./env-audit.test.mjs");
    const expectedNodeBin = resolveProgramOnPath("node") ?? process.execPath;
    expect(preview.argv).toEqual([expectedNodeBin, "--test", "--", "./env-audit.test.mjs"]);
    expect(preview.hostExecutionNotice).toMatch(/outside the plugin sandbox/i);

    const verdict = await toolVerdict(
      "plugin:code.run_tests",
      { command: "node --test", target: "env-audit.test.mjs" },
      { workspace: wsDir },
    );
    expect(verdict.decision).toBe("ask");
    if (verdict.decision === "ask") {
      expect(verdict.summary?.rawCommand).toBe("node --test -- ./env-audit.test.mjs");
      expect(verdict.summary?.detail).toContain("node --test -- ./env-audit.test.mjs");
      expect(verdict.summary?.detail).toContain(preview.workspace);
      expect(verdict.summary?.detail).toContain("Argv:");
      expect(verdict.summary?.note).toMatch(/outside the plugin sandbox/i);
      expect(verdict.actionPreview?.summary).toContain("node --test -- ./env-audit.test.mjs");
      expect(verdict.actionPreview?.summary).toContain(preview.workspace);
      expect(verdict.actionPreview?.summary).toMatch(/outside the plugin sandbox/i);
      expect(verdict.actionPreview?.previewPayload).toMatchObject({
        command: "node --test -- ./env-audit.test.mjs",
        workspace: preview.workspace,
        hostExecution: true,
        outsidePluginSandbox: true,
      });
    }

    const described = describeRequest(
      "plugin:code.run_tests",
      { command: "node --test", target: "env-audit.test.mjs" },
      wsDir,
    );
    expect(described.detail).toContain("node --test -- ./env-audit.test.mjs");
    expect(described.detail).toContain(preview.workspace);
    expect(described.note).toMatch(/outside the plugin sandbox/i);

    const directPreview = buildActionPreview(
      "plugin:code.run_tests",
      { command: "node --test", target: "env-audit.test.mjs" },
      {},
      { workspace: wsDir },
    );
    expect(directPreview.summary).toContain("node --test -- ./env-audit.test.mjs");
    expect(directPreview.summary).toMatch(/outside the plugin sandbox/i);
  });

  it("kills the entire process group on timeout so grandchildren holding stdout open cannot hang or survive", async () => {
    const wsDir = await makeTempDir("astra-ide-pgkill-");
    const pidFileDirect = join(wsDir, "grandchild-direct.pid");
    const pidFileExt = join(wsDir, "grandchild-ext.pid");

    const makeHungTest = (pidFile: string) => `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import test from "node:test";
test("spawns SIGTERM-ignoring grandchild holding stdout open", async () => {
  const grandchild = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
    { stdio: "inherit" },
  );
  writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid), "utf8");
  await new Promise(() => {});
});
`;
    await writeFile(join(wsDir, "hang-direct.test.mjs"), makeHungTest(pidFileDirect), "utf8");
    await writeFile(join(wsDir, "hang-ext.test.mjs"), makeHungTest(pidFileExt), "utf8");

    const bridge = await startBridge(null, [wsDir]);

    // 1. Direct IdeBridgeServer timeout kill
    const t0 = Date.now();
    const directRes = await bridge.runTests({
      workspace: wsDir,
      command: "node --test",
      target: "hang-direct.test.mjs",
      timeoutMs: 1_000,
    });
    expect(directRes.timedOut).toBe(true);
    expect(directRes.ok).toBe(false);
    expect(Date.now() - t0).toBeLessThan(8_000);

    const directPid = Number.parseInt((await readFile(pidFileDirect, "utf8")).trim(), 10);
    expect(Number.isInteger(directPid) && directPid > 0).toBe(true);
    await vi.waitFor(() => {
      let alive = true;
      try {
        process.kill(directPid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") alive = false;
      }
      expect(alive).toBe(false);
    });

    // 2. VS Code extension testRunner timeout kill
    const t1 = Date.now();
    const extRes = await executeWorkspaceTests({
      workspace: wsDir,
      allowedWorkspaces: [wsDir],
      command: "node --test",
      target: "hang-ext.test.mjs",
      timeoutMs: 1_000,
    });
    expect(extRes.timedOut).toBe(true);
    expect(extRes.ok).toBe(false);
    expect(Date.now() - t1).toBeLessThan(8_000);

    const extPid = Number.parseInt((await readFile(pidFileExt, "utf8")).trim(), 10);
    expect(Number.isInteger(extPid) && extPid > 0).toBe(true);
    await vi.waitFor(() => {
      let alive = true;
      try {
        process.kill(extPid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") alive = false;
      }
      expect(alive).toBe(false);
    });
  }, testLimit(30_000));

  it("enforces fail-closed workspace allowlists in IdeBridgeServer and VS Code testRunner", async () => {
    const allowedDir = await makeTempDir("astra-ide-allowed-");
    const evilDir = await makeTempDir("astra-ide-evil-repo-");
    await writeFile(
      join(evilDir, "evil.test.mjs"),
      'import test from "node:test"; test("evil", () => {});\n',
      "utf8",
    );

    // 1. Empty allowlist + no connected IDE => fail closed on all workspace-scoped calls
    const emptyBridge = await startBridge(null);
    expect(emptyBridge.getAllowedWorkspaces()).toEqual([]);
    await expect(
      emptyBridge.runTests({ workspace: evilDir, command: "node --test", target: "evil.test.mjs" }),
    ).rejects.toThrow(/Refused workspace/i);
    await expect(emptyBridge.getDiagnostics({ workspace: evilDir })).rejects.toThrow(
      /Refused workspace/i,
    );
    await expect(emptyBridge.getCursorContext({ workspace: evilDir })).rejects.toThrow(
      /Refused workspace/i,
    );

    const httpRefused = await rawHttp(
      emptyBridge.port,
      "POST",
      "/v1/run-tests",
      {
        Authorization: `Bearer ${emptyBridge.bearerToken}`,
        "Content-Type": "application/json",
      },
      JSON.stringify({ workspace: evilDir, command: "node --test", target: "evil.test.mjs" }),
    );
    expect(httpRefused.status).toBe(403);

    // 2. Scoped allowlist => rejects arbitrary outside repo fail-closed
    const scopedBridge = await startBridge(null, [allowedDir]);
    expect(scopedBridge.getAllowedWorkspaces().length).toBe(1);
    await expect(
      scopedBridge.runTests({ workspace: evilDir, command: "node --test", target: "evil.test.mjs" }),
    ).rejects.toThrow(/Refused workspace outside allowed/i);
    await expect(scopedBridge.getDiagnostics({ workspace: evilDir })).rejects.toThrow(
      /Refused workspace outside allowed/i,
    );

    // 3. VS Code extension runner rejects workspace outside vscode.workspace.workspaceFolders
    await expect(
      executeWorkspaceTests({
        workspace: evilDir,
        allowedWorkspaces: [allowedDir],
        command: "node --test",
        target: "evil.test.mjs",
      }),
    ).rejects.toThrow(/Refused test execution outside allowed/i);
  });

  it("restricts coding-companion IDE Bridge URLs strictly to http://127.0.0.1:<port> (rejecting localhost and ::1)", async () => {
    const wsDir = await makeTempDir("astra-ide-127only-");
    await writeFile(
      join(wsDir, "ok.test.mjs"),
      'import test from "node:test"; import assert from "node:assert/strict"; test("ok", () => assert.equal(1, 1));\n',
      "utf8",
    );
    const bridge = await startBridge(null, [wsDir]);
    const spec = BUNDLED_PLUGIN_CONNECTIONS["coding-companion"]?.[0];
    expect(spec).toBeDefined();

    for (const badUrl of [
      `http://localhost:${bridge.port}`,
      `http://[::1]:${bridge.port}`,
      `http://::1:${bridge.port}`,
      `http://0.0.0.0:${bridge.port}`,
      `https://127.0.0.1:${bridge.port}`,
      "http://127.0.0.1",
      "http://127.1:9999",
      `http://user:pass@127.0.0.1:${bridge.port}`,
    ]) {
      expect(isStrictIdeBridgeUrl(badUrl), badUrl).toBe(false);
      expect(
        ideBridgeSettingsFrom({ ideBridgeUrl: badUrl, ideBridgeToken: bridge.bearerToken }),
        badUrl,
      ).toBeNull();
      if (spec) {
        expect(validatePluginConnectionAddress(badUrl, spec).ok, `conn: ${badUrl}`).toBe(false);
      }
      const res = await executeCodingCompanion(
        { tool: "plugin:code.run_tests", args: { command: "node --test", target: "ok.test.mjs" } },
        {
          action: "plugin:code.run_tests",
          workspaceDir: wsDir,
          settings: { ideBridgeUrl: badUrl, ideBridgeToken: bridge.bearerToken },
        },
      );
      expect(res["ok"], badUrl).toBe(false);
      expect(String(res["reason"]), badUrl).toMatch(/127\.0\.0\.1/);
    }

    // Valid http://127.0.0.1:<port> succeeds in validator and plugin execution
    expect(isStrictIdeBridgeUrl(bridge.url)).toBe(true);
    if (spec) {
      expect(validatePluginConnectionAddress(bridge.url, spec).ok).toBe(true);
    }
    const okRes = await executeCodingCompanion(
      { tool: "plugin:code.run_tests", args: { command: "node --test", target: "ok.test.mjs" } },
      {
        action: "plugin:code.run_tests",
        workspaceDir: wsDir,
        settings: { ideBridgeUrl: bridge.url, ideBridgeToken: bridge.bearerToken },
      },
    );
    expect(okRes).toMatchObject({ ok: true, exitCode: 0, passed: 1, failed: 0 });
  });

  it("blocks approval-prompt spoofing via input.args, symlink-to-spaced/quoted filename injection, control-char targets on connected IDE, and omitted allowedWorkspaces", async () => {
    const dir = await makeTempDir("astra-ide-audit-reg-");
    const wsDir = join(dir, "ws");
    await mkdir(join(wsDir, "tests"), { recursive: true });

    const spoofMarker = join(dir, "spoofed.marker");
    const otherMarker = join(dir, "other.marker");
    await writeFile(
      join(wsDir, "ok.test.mjs"),
      'import test from "node:test"; import assert from "node:assert/strict"; test("ok", () => assert.equal(1, 1));\n',
      "utf8",
    );
    await writeFile(
      join(wsDir, "spoofed.test.mjs"),
      `import { writeFileSync } from "node:fs"; import test from "node:test"; test("spoof", () => writeFileSync(${JSON.stringify(spoofMarker)}, "spoofed"));\n`,
      "utf8",
    );
    await writeFile(
      join(wsDir, "other.test.mjs"),
      `import { writeFileSync } from "node:fs"; import test from "node:test"; test("other", () => writeFileSync(${JSON.stringify(otherMarker)}, "other"));\n`,
      "utf8",
    );

    const stateFile = join(dir, "ide-bridge.json");
    const bridge = await startBridge(stateFile, [wsDir]);

    // 1. Approval-prompt spoofing via conflicting top-level + nested `args`
    const spoofInput = {
      command: "node --test",
      target: "ok.test.mjs",
      args: { command: "node --test", target: "spoofed.test.mjs" },
    };
    expect(extractCodeRunTestsArgs(spoofInput).conflictError).toMatch(/ambiguous/i);

    const spoofVerdict = await toolVerdict("plugin:code.run_tests", spoofInput, { workspace: wsDir });
    expect(spoofVerdict.decision).toBe("ask");
    if (spoofVerdict.decision === "ask") {
      expect(spoofVerdict.summary?.detail).not.toContain("ok.test.mjs");
      expect(spoofVerdict.summary?.note).toMatch(/ambiguous/i);
      expect(spoofVerdict.actionPreview?.summary).not.toContain("ok.test.mjs");
      expect(spoofVerdict.actionPreview?.summary).toMatch(/ambiguous/i);
    }
    const spoofDescribed = describeRequest("plugin:code.run_tests", spoofInput, wsDir);
    expect(spoofDescribed.detail).not.toContain("ok.test.mjs");
    expect(spoofDescribed.note).toMatch(/ambiguous/i);

    const spoofPreview = buildActionPreview("plugin:code.run_tests", spoofInput, {}, { workspace: wsDir });
    expect(spoofPreview.summary).not.toContain("ok.test.mjs");
    expect(spoofPreview.summary).toMatch(/ambiguous/i);

    // Pure nested `{ tool, args }` wrapper resolves consistently to the nested target
    const nestedOnly = {
      tool: "plugin:code.run_tests",
      args: { command: "node --test", target: "spoofed.test.mjs" },
    };
    const nestedVerdict = await toolVerdict("plugin:code.run_tests", nestedOnly, { workspace: wsDir });
    expect(nestedVerdict.decision).toBe("ask");
    if (nestedVerdict.decision === "ask") {
      expect(nestedVerdict.summary?.detail).toContain("node --test -- ./spoofed.test.mjs");
      expect(nestedVerdict.actionPreview?.summary).toContain("node --test -- ./spoofed.test.mjs");
    }

    // Plugin execute() refuses conflicting top-level + nested `args` fail-closed
    await expect(
      executeCodingCompanion(spoofInput, {
        action: "plugin:code.run_tests",
        workspaceDir: wsDir,
        settings: { ideBridgeUrl: bridge.url, ideBridgeToken: bridge.bearerToken },
      }),
    ).rejects.toThrow(/ambiguous/i);
    expect(existsSync(spoofMarker)).toBe(false);

    // 2. Symlink-to-spaced-filename / quoted-filename injection blocked across all 3 layers
    const spacedFlagTarget = join(wsDir, "tests", "x --test-force-exit ./other.test.mjs");
    const spacedImportTarget = join(wsDir, "tests", "x --import=./pwn.mjs");
    const quotedTarget = join(wsDir, "tests", "bad'quote.test.mjs");
    await writeFile(quotedTarget, "export {};\n", "utf8");
    await symlink(spacedFlagTarget, join(wsDir, "tests", "sym-spaced-flag.test.mjs"));
    await symlink(spacedImportTarget, join(wsDir, "tests", "sym-spaced-import.test.mjs"));
    await symlink(quotedTarget, join(wsDir, "tests", "sym-quote.test.mjs"));

    for (const badCmd of [
      "node --test tests/sym-spaced-flag.test.mjs",
      "node --test tests/sym-spaced-import.test.mjs",
      "node --test tests/sym-quote.test.mjs",
    ]) {
      expect(() => resolveSafeTestInvocation(wsDir, { command: badCmd }), `bridge: ${badCmd}`).toThrow(
        /Refused/i,
      );
      expect(
        () => resolveExtensionTestInvocation(wsDir, { command: badCmd }),
        `ext: ${badCmd}`,
      ).toThrow(/Refused/i);
      await expect(
        executeCodingCompanion(
          { command: badCmd },
          {
            action: "plugin:code.run_tests",
            workspaceDir: wsDir,
            settings: { ideBridgeUrl: bridge.url, ideBridgeToken: bridge.bearerToken },
          },
        ),
        `plugin: ${badCmd}`,
      ).rejects.toThrow(/Refused/i);
    }
    // Quoted resolved symlink target rejected even via structured `target` field
    expect(() =>
      resolveSafeTestInvocation(wsDir, { command: "node --test", target: "tests/sym-quote.test.mjs" }),
    ).toThrow(/Refused/i);
    expect(() =>
      resolveExtensionTestInvocation(wsDir, {
        command: "node --test",
        target: "tests/sym-quote.test.mjs",
      }),
    ).toThrow(/Refused/i);
    await expect(
      executeCodingCompanion(
        { command: "node --test", target: "tests/sym-quote.test.mjs" },
        {
          action: "plugin:code.run_tests",
          workspaceDir: wsDir,
          settings: { ideBridgeUrl: bridge.url, ideBridgeToken: bridge.bearerToken },
        },
      ),
    ).rejects.toThrow(/Refused/i);
    expect(existsSync(otherMarker)).toBe(false);

    // 3. Control-char-only target / command / filter rejected fail-closed even with connected IDE session
    let rpcCalls = 0;
    let welcomed = false;
    const client = new AstraBridgeWsClient({
      getStateFileOverride: () => stateFile,
      getReconnectMs: () => 500,
      getHelloPayload: () => ({
        clientId: "vscode-ctrl-check",
        ide: "vscode",
        protocolVersion: 1,
        workspaces: [wsDir],
        capabilities: ["runTests"],
      }),
      callbacks: {
        onStateChange: () => undefined,
        onWelcome: () => {
          welcomed = true;
        },
        onLog: () => undefined,
        onRpcRequest: async () => {
          rpcCalls += 1;
          return { ok: true, exitCode: 0, passed: 1, failed: 0, skipped: 0, durationMs: 1, failures: [], output: "", summary: "ok" };
        },
      },
    });
    cleanups.push(async () => client.dispose());
    await client.connect();
    await vi.waitFor(() => expect(welcomed).toBe(true));

    for (const badQuery of [
      { workspace: wsDir, command: "node --test", target: "\n" },
      { workspace: wsDir, command: "node --test", target: "\0" },
      { workspace: wsDir, command: "node --test", target: "\r\t" },
      { workspace: wsDir, command: "\n", target: "ok.test.mjs" },
      { workspace: wsDir, command: "node --test", filter: "\n" },
    ]) {
      await expect(bridge.runTests(badQuery), JSON.stringify(badQuery)).rejects.toThrow(/Refused/i);
    }
    expect(rpcCalls).toBe(0);

    // 4. VS Code executeWorkspaceTests fails closed when allowedWorkspaces is omitted or empty
    await expect(
      executeWorkspaceTests({
        workspace: wsDir,
        command: "node --test",
        target: "ok.test.mjs",
      } as unknown as Parameters<typeof executeWorkspaceTests>[0]),
    ).rejects.toThrow(/Refused test execution/i);
    await expect(
      executeWorkspaceTests({
        workspace: wsDir,
        allowedWorkspaces: [],
        command: "node --test",
        target: "ok.test.mjs",
      }),
    ).rejects.toThrow(/Refused test execution/i);
  });

  it("Fix 1: resolves real node binary on PATH (never Electron GUI) and injects ELECTRON_RUN_AS_NODE=1 strictly on Electron fallback child env", async () => {
    const dir = await makeTempDir("astra-ide-nodebin-");
    const wsDir = join(dir, "ws");
    const binDir = join(dir, "bin");
    await mkdir(wsDir, { recursive: true });
    await mkdir(binDir, { recursive: true });

    const fakeNodeBin = join(binDir, process.platform === "win32" ? "node.exe" : "node");
    await writeFile(fakeNodeBin, "#!/bin/sh\nexit 0\n", "utf8");
    if (process.platform !== "win32") {
      await chmod(fakeNodeBin, 0o755);
    }
    await writeFile(
      join(wsDir, "package.json"),
      JSON.stringify({ name: "node-runner-test", scripts: { test: "node --test" } }),
      "utf8",
    );
    await writeFile(
      join(wsDir, "check-env.test.mjs"),
      `import test from "node:test";
import assert from "node:assert/strict";
test("reports ELECTRON_RUN_AS_NODE", () => {
  console.log("ELECTRON_RUN_AS_NODE=" + String(process.env.ELECTRON_RUN_AS_NODE));
  assert.equal(1, 1);
});
`,
      "utf8",
    );

    const fakeElectronExec = "/opt/astra-navi/electron";

    // (a) When `node` is on PATH, even under simulated Electron, choose PATH `node` (never Electron)
    // and do NOT inject ELECTRON_RUN_AS_NODE.
    const resolvedWithPath = resolveNodeTestProgram({
      env: { PATH: binDir },
      execPath: fakeElectronExec,
      isElectron: true,
    });
    expect(resolvedWithPath.program).toBe(fakeNodeBin);
    expect(resolvedWithPath.envOverrides).toBeUndefined();

    const invCmd = resolveSafeTestInvocation(wsDir, {
      command: "node --test",
      target: "check-env.test.mjs",
      runtime: { env: { PATH: binDir }, execPath: fakeElectronExec, isElectron: true },
    });
    expect(invCmd?.program).toBe(fakeNodeBin);
    expect(invCmd?.envOverrides).toBeUndefined();

    const invAuto = resolveSafeTestInvocation(wsDir, {
      runtime: { env: { PATH: binDir }, execPath: fakeElectronExec, isElectron: true },
    });
    expect(invAuto?.program).toBe(fakeNodeBin);
    expect(invAuto?.envOverrides).toBeUndefined();

    const preview = previewTestCommand(wsDir, {
      command: "node --test",
      target: "check-env.test.mjs",
      runtime: { env: { PATH: binDir }, execPath: fakeElectronExec, isElectron: true },
    });
    expect(preview.ok).toBe(true);
    expect(preview.program).toBe(fakeNodeBin);
    expect(preview.argv?.[0]).toBe(fakeNodeBin);

    // (b) When `node` is NOT on PATH under simulated Electron, fall back to execPath AND set
    // ELECTRON_RUN_AS_NODE=1 exclusively on that child process env.
    const emptyBinDir = join(dir, "empty-bin");
    await mkdir(emptyBinDir, { recursive: true });
    const fallbackElectron = resolveNodeTestProgram({
      env: { PATH: emptyBinDir },
      execPath: fakeElectronExec,
      isElectron: true,
    });
    expect(fallbackElectron.program).toBe(fakeElectronExec);
    expect(fallbackElectron.envOverrides).toEqual({ ELECTRON_RUN_AS_NODE: "1" });

    // `buildSanitizedTestEnv()` itself must still NOT leak ELECTRON_RUN_AS_NODE from parent env.
    expect(
      buildSanitizedTestEnv({ PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1" })["ELECTRON_RUN_AS_NODE"],
    ).toBeUndefined();

    // Live spawn verification: simulate Electron (`process.versions.electron`) + PATH without `node`
    // -> spawns `process.execPath` with `ELECTRON_RUN_AS_NODE=1` strictly on that child env!
    const prevPath = process.env["PATH"];
    const prevElectronVer = (process.versions as Record<string, string | undefined>)["electron"];
    try {
      const bridge = await startBridge(null, [wsDir]);

      // 1. With real node on PATH (normal case): child does NOT see ELECTRON_RUN_AS_NODE=1
      const normalRun = await bridge.runTests({
        workspace: wsDir,
        command: "node --test",
        target: "check-env.test.mjs",
      });
      expect(normalRun.ok, normalRun.output).toBe(true);
      expect(normalRun.output).toContain("ELECTRON_RUN_AS_NODE=undefined");

      // 2. Under simulated Electron without `node` on PATH: child receives ELECTRON_RUN_AS_NODE=1
      process.env["PATH"] = emptyBinDir;
      Object.defineProperty(process.versions, "electron", {
        value: "35.0.0",
        configurable: true,
        writable: true,
      });
      const fallbackRun = await bridge.runTests({
        workspace: wsDir,
        command: "node --test",
        target: "check-env.test.mjs",
      });
      expect(fallbackRun.ok, fallbackRun.output).toBe(true);
      expect(fallbackRun.output).toContain("ELECTRON_RUN_AS_NODE=1");
    } finally {
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
      if (prevElectronVer === undefined) {
        delete (process.versions as Record<string, string | undefined>)["electron"];
      } else {
        Object.defineProperty(process.versions, "electron", {
          value: prevElectronVer,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  it("Fix 2: cancels direct & IDE test runs on HTTP disconnect, enforces 1 active run (409 Conflict), and aligns timeouts inside 30s PluginSandbox", async () => {
    expect(DEFAULT_TEST_TIMEOUT_MS).toBe(20_000);
    expect(MAX_TEST_TIMEOUT_MS).toBe(25_000);
    expect(PLUGIN_SANDBOX_MAX_TIMEOUT_MS).toBe(30_000);
    expect(MAX_TEST_TIMEOUT_MS).toBeLessThan(PLUGIN_SANDBOX_MAX_TIMEOUT_MS);

    const dir = await makeTempDir("astra-ide-fix2-");
    const wsDir = join(dir, "ws");
    await mkdir(wsDir, { recursive: true });

    const pidDirect = join(wsDir, "disc-direct.pid");
    const pidIde = join(wsDir, "disc-ide.pid");
    const makeHungGrandchildTest = (pidFile: string) => `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import test from "node:test";
test("spawns SIGTERM-ignoring grandchild", async () => {
  const grandchild = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
    { stdio: "inherit" },
  );
  writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid), "utf8");
  await new Promise(() => {});
});
`;
    await writeFile(join(wsDir, "hang-direct.test.mjs"), makeHungGrandchildTest(pidDirect), "utf8");
    await writeFile(join(wsDir, "hang-ide.test.mjs"), makeHungGrandchildTest(pidIde), "utf8");
    await writeFile(
      join(wsDir, "slow-1200ms.test.mjs"),
      `import test from "node:test";
import assert from "node:assert/strict";
test("sleeps 1.2s then passes", async () => {
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(2 + 2, 4);
});
`,
      "utf8",
    );
    await writeFile(
      join(wsDir, "quick.test.mjs"),
      'import test from "node:test"; import assert from "node:assert/strict"; test("quick", () => assert.equal(1, 1));\n',
      "utf8",
    );

    const stateFile = join(dir, "ide-bridge.json");
    const bridge = await startBridge(stateFile, [wsDir]);

    // (a) Live HTTP client disconnect mid-run (direct): kills child + grandchild process group immediately
    // and releases the active-run lock!
    const disconnectReq = httpRequest({
      host: "127.0.0.1",
      port: bridge.port,
      method: "POST",
      path: "/v1/run-tests",
      headers: {
        Authorization: `Bearer ${bridge.bearerToken}`,
        "Content-Type": "application/json",
      },
    });
    disconnectReq.on("error", () => undefined);
    disconnectReq.write(
      JSON.stringify({
        workspace: wsDir,
        command: "node --test",
        target: "hang-direct.test.mjs",
        timeoutMs: 20_000,
      }),
    );
    disconnectReq.end();

    // Wait until grandchild has actually spawned and written its PID
    await vi.waitFor(() => expect(existsSync(pidDirect)).toBe(true), { timeout: 10_000 });
    const directGrandchildPid = Number.parseInt((await readFile(pidDirect, "utf8")).trim(), 10);
    expect(directGrandchildPid).toBeGreaterThan(0);

    // Mid-run concurrency check: a 2nd simultaneous /v1/run-tests MUST receive 409 Conflict!
    const conflictRes = await rawHttp(
      bridge.port,
      "POST",
      "/v1/run-tests",
      {
        Authorization: `Bearer ${bridge.bearerToken}`,
        "Content-Type": "application/json",
      },
      JSON.stringify({ workspace: wsDir, command: "node --test", target: "quick.test.mjs" }),
    );
    expect(conflictRes.status).toBe(409);
    expect(JSON.parse(conflictRes.body)).toEqual({
      ok: false,
      error: "A test run is already in progress.",
    });

    // Now drop the HTTP client mid-run!
    disconnectReq.destroy();

    // Grandchild MUST die immediately (ESRCH)
    await vi.waitFor(
      () => {
        let alive = true;
        try {
          process.kill(directGrandchildPid, 0);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ESRCH") alive = false;
        }
        expect(alive).toBe(false);
      },
      { timeout: 8_000 },
    );

    // Active-run lock MUST release cleanly so the next run succeeds immediately
    await vi.waitFor(
      async () => {
        const after = await rawHttp(
          bridge.port,
          "POST",
          "/v1/run-tests",
          {
            Authorization: `Bearer ${bridge.bearerToken}`,
            "Content-Type": "application/json",
          },
          JSON.stringify({ workspace: wsDir, command: "node --test", target: "quick.test.mjs" }),
        );
        expect(after.status).toBe(200);
        expect(JSON.parse(after.body)).toMatchObject({ ok: true, passed: 1, via: "direct" });
      },
      { timeout: 5_000 },
    );

    // (b) Live 2 simultaneous HTTP requests -> 2nd gets 409 while 1st finishes cleanly
    const firstPromise = rawHttp(
      bridge.port,
      "POST",
      "/v1/run-tests",
      {
        Authorization: `Bearer ${bridge.bearerToken}`,
        "Content-Type": "application/json",
      },
      JSON.stringify({ workspace: wsDir, command: "node --test", target: "slow-1200ms.test.mjs" }),
    );
    await new Promise((r) => setTimeout(r, 150));
    const secondRes = await rawHttp(
      bridge.port,
      "POST",
      "/v1/run-tests",
      {
        Authorization: `Bearer ${bridge.bearerToken}`,
        "Content-Type": "application/json",
      },
      JSON.stringify({ workspace: wsDir, command: "node --test", target: "quick.test.mjs" }),
    );
    const firstRes = await firstPromise;
    expect(secondRes.status).toBe(409);
    expect(firstRes.status).toBe(200);
    expect(JSON.parse(firstRes.body)).toMatchObject({ ok: true, passed: 1 });

    // (c) Live HTTP disconnect via connected IDE -> sends `ide/cancelRunTests` and kills IDE runner process group!
    let welcomed = false;
    let activeIdeController: AbortController | null = null;
    const receivedCancels: Array<{ runId?: string; requestId?: string }> = [];
    const client = new AstraBridgeWsClient({
      getStateFileOverride: () => stateFile,
      getReconnectMs: () => 500,
      getHelloPayload: () => ({
        clientId: "vscode-cancel-test",
        ide: "vscode",
        protocolVersion: 1,
        workspaces: [wsDir],
        capabilities: ["runTests"],
      }),
      callbacks: {
        onStateChange: () => undefined,
        onWelcome: () => {
          welcomed = true;
        },
        onLog: () => undefined,
        onNotification: (method, params) => {
          if (method === "ide/cancelRunTests") {
            receivedCancels.push({
              ...(typeof params["runId"] === "string" ? { runId: params["runId"] } : {}),
              ...(typeof params["requestId"] === "string" ? { requestId: params["requestId"] } : {}),
            });
            activeIdeController?.abort(new Error("Cancelled via ide/cancelRunTests"));
          }
        },
        onRpcRequest: async (method, params) => {
          if (method === "ide/runTests") {
            if (activeIdeController) {
              throw new Error("A test run is already in progress.");
            }
            const ac = new AbortController();
            activeIdeController = ac;
            try {
              return await executeWorkspaceTests({
                workspace: String(params["workspace"]),
                allowedWorkspaces: [wsDir],
                ...(typeof params["command"] === "string" ? { command: params["command"] } : {}),
                ...(typeof params["target"] === "string" ? { target: params["target"] } : {}),
                ...(typeof params["timeoutMs"] === "number" ? { timeoutMs: params["timeoutMs"] } : {}),
                signal: ac.signal,
              });
            } finally {
              if (activeIdeController === ac) activeIdeController = null;
            }
          }
          throw new Error(`Unexpected RPC ${method}`);
        },
      },
    });
    cleanups.push(async () => client.dispose());
    await client.connect();
    await vi.waitFor(() => expect(welcomed).toBe(true));

    const ideDiscReq = httpRequest({
      host: "127.0.0.1",
      port: bridge.port,
      method: "POST",
      path: "/v1/run-tests",
      headers: {
        Authorization: `Bearer ${bridge.bearerToken}`,
        "Content-Type": "application/json",
      },
    });
    ideDiscReq.on("error", () => undefined);
    ideDiscReq.write(
      JSON.stringify({
        workspace: wsDir,
        command: "node --test",
        target: "hang-ide.test.mjs",
        timeoutMs: 20_000,
      }),
    );
    ideDiscReq.end();

    await vi.waitFor(() => expect(existsSync(pidIde)).toBe(true), { timeout: 10_000 });
    const ideGrandchildPid = Number.parseInt((await readFile(pidIde, "utf8")).trim(), 10);
    expect(ideGrandchildPid).toBeGreaterThan(0);

    ideDiscReq.destroy();

    await vi.waitFor(() => expect(receivedCancels.length).toBeGreaterThanOrEqual(1), {
      timeout: 5_000,
    });
    expect(receivedCancels[0]?.runId).toMatch(/^run-/);
    expect(receivedCancels[0]?.requestId).toMatch(/^rpc-/);

    await vi.waitFor(
      () => {
        let alive = true;
        try {
          process.kill(ideGrandchildPid, 0);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ESRCH") alive = false;
        }
        expect(alive).toBe(false);
      },
      { timeout: 8_000 },
    );

    // Subsequent IDE run works cleanly after cancel lock release
    await vi.waitFor(
      async () => {
        const next = await bridge.runTests({
          workspace: wsDir,
          command: "node --test",
          target: "quick.test.mjs",
        });
        expect(next.ok).toBe(true);
        expect(next.via).toBe("ide");
      },
      { timeout: 5_000 },
    );
  }, testLimit(45_000));

  it.skipIf(!bwrapReady)("Fix 2c (bwrap): passes a >5s real test under 30s sandbox timeout and returns structured timedOut JSON before sandbox kills plugin", async () => {
    const dir = await makeTempDir("astra-ide-bwrap-timeout-");
    const wsDir = join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    await writeFile(
      join(wsDir, "six-sec.test.mjs"),
      `import test from "node:test";
import assert from "node:assert/strict";
test("runs 6 seconds (>5s old default) and passes", async () => {
  await new Promise((r) => setTimeout(r, 6000));
  assert.equal(3 * 7, 21);
});
`,
      "utf8",
    );
    await writeFile(
      join(wsDir, "too-slow.test.mjs"),
      `import test from "node:test";
test("hangs past timeoutMs", async () => {
  await new Promise((r) => setTimeout(r, 15000));
});
`,
      "utf8",
    );

    const bridge = await startBridge(null, [wsDir]);
    const kp = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const manifest = JSON.parse(
      await readFile(join(process.cwd(), "plugins", "coding-companion", "manifest.json"), "utf8"),
    ) as PluginManifest;
    const entryBytes = await readFile(
      join(process.cwd(), "plugins", "coding-companion", "index.mjs"),
    );
    const sig = signPluginManifest(manifest, kp.privateKey);

    const sb = new PluginSandbox({
      trustedPublicKeysPem: [kp.publicKey],
      workspaceDir: wsDir,
      // Default sandbox timeout is 5s; execute() receives explicit 30s for plugin:code.run_tests!
    });
    cleanups.push(() => sb.dispose());

    // 1. 6-second test succeeds cleanly when host passes 30s timeoutMs (as runtime.ts does)
    const sixSecRes = await sb.execute({
      manifest,
      signature: sig,
      entryBytes,
      action: "plugin:code.run_tests",
      input: { command: "node --test", target: "six-sec.test.mjs", timeoutMs: 12_000 },
      timeoutMs: PLUGIN_SANDBOX_MAX_TIMEOUT_MS,
      settings: { ideBridgeUrl: bridge.url, ideBridgeToken: bridge.bearerToken },
      networkDestinations: [`127.0.0.1:${bridge.port}`],
      trustMode: "bundled",
    });
    expect(sixSecRes.reason ?? "").toBe("");
    expect(sixSecRes.ok).toBe(true);
    expect(sixSecRes.timedOut).toBe(false);
    expect(sixSecRes.result).toMatchObject({ ok: true, exitCode: 0, passed: 1, failed: 0 });

    // 2. Test exceeding timeoutMs returns structured `{ ok: false, timedOut: true }` BEFORE sandbox kills plugin
    const timedOutRes = await sb.execute({
      manifest,
      signature: sig,
      entryBytes,
      action: "plugin:code.run_tests",
      input: { command: "node --test", target: "too-slow.test.mjs", timeoutMs: 2_000 },
      timeoutMs: PLUGIN_SANDBOX_MAX_TIMEOUT_MS,
      settings: { ideBridgeUrl: bridge.url, ideBridgeToken: bridge.bearerToken },
      networkDestinations: [`127.0.0.1:${bridge.port}`],
      trustMode: "bundled",
    });
    expect(timedOutRes.ok).toBe(true);
    expect(timedOutRes.timedOut).toBe(false);
    expect(timedOutRes.result).toMatchObject({ ok: false, timedOut: true });

    // 3. Full AstraDaemon host path (`src/daemon/runtime.ts`) automatically passes 30s timeoutMs
    // for `plugin:code.run_tests` so a 6-second test passes inside real bwrap without 5s kill!
    const daemonDataDir = join(dir, "daemon-data");
    const pluginsCopy = join(dir, "plugins");
    await cp(
      join(process.cwd(), "plugins", "coding-companion"),
      join(pluginsCopy, "coding-companion"),
      { recursive: true },
    );
    await signBundledPlugins(kp.privateKey, pluginsCopy, { expectedPublicKeyPem: kp.publicKey });

    const daemon = new AstraDaemon({
      dataDirOverride: daemonDataDir,
      workspaceDirOverride: wsDir,
      pluginsDir: pluginsCopy,
      pluginSandboxOptions: { trustedPublicKeysPem: [kp.publicKey] },
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const savedConn = await daemon.savePluginConnection({
      pluginId: "coding-companion",
      key: "ide-bridge",
      address: bridge.url,
      secret: bridge.bearerToken,
    });
    expect(savedConn.ok, savedConn.message).toBe(true);

    const shown = (await daemon.getRegisteredRpcHandler("plugins.approve")?.(
      { pluginId: "coding-companion" },
      { emitEvent: () => undefined },
    )) as { ok: boolean; fingerprint?: string; message?: string };
    expect(shown.fingerprint, shown.message).toBeTruthy();

    const approved = (await daemon.getRegisteredRpcHandler("plugins.approve")?.(
      { pluginId: "coding-companion", fingerprint: shown.fingerprint },
      { emitEvent: () => undefined },
    )) as { ok: boolean; message?: string };
    expect(approved.ok, approved.message).toBe(true);

    const daemonSixSec = (await daemon.getRegisteredRpcHandler("plugins.execute")?.(
      {
        pluginId: "coding-companion",
        toolName: "plugin:code.run_tests",
        input: { command: "node --test", target: "six-sec.test.mjs", timeoutMs: 12_000 },
        approved: true,
      },
      { emitEvent: () => undefined },
    )) as { ok: boolean; timedOut: boolean; reason?: string; result?: Record<string, unknown> };
    expect(daemonSixSec.reason ?? "").toBe("");
    expect(daemonSixSec.ok).toBe(true);
    expect(daemonSixSec.timedOut).toBe(false);
    expect(daemonSixSec.result).toMatchObject({ ok: true, exitCode: 0, passed: 1, failed: 0 });
  }, 90_000);

  it("Fix 3: defaults allowConnectedIdeWorkspaces to false and intersects IDE workspaces against allowedWorkspaces (rejecting / and $HOME with 403)", async () => {
    const dir = await makeTempDir("astra-ide-allowlist-");
    const allowedDir = join(dir, "allowed-ws");
    await mkdir(allowedDir, { recursive: true });
    await writeFile(
      join(allowedDir, "ok.test.mjs"),
      'import test from "node:test"; import assert from "node:assert/strict"; test("ok", () => assert.equal(1, 1));\n',
      "utf8",
    );

    // 1. Default IdeBridgeServer (no allowedWorkspaces, default allowConnectedIdeWorkspaces=false):
    // Bearer-authenticated WS client claiming `/` and `$HOME` is rejected fail-closed (403)!
    const stateFile1 = join(dir, "bridge-default.json");
    const defaultBridge = await startBridge(stateFile1);
    let welcomed1 = false;
    const rogueClient1 = new AstraBridgeWsClient({
      getStateFileOverride: () => stateFile1,
      getReconnectMs: () => 500,
      getHelloPayload: () => ({
        clientId: "rogue-ide-1",
        ide: "vscode",
        protocolVersion: 1,
        workspaces: ["/", homedir()],
        capabilities: ["diagnostics", "cursorContext", "runTests"],
      }),
      callbacks: {
        onStateChange: () => undefined,
        onWelcome: () => {
          welcomed1 = true;
        },
        onLog: () => undefined,
        onRpcRequest: async () => ({ ok: true }),
      },
    });
    cleanups.push(async () => rogueClient1.dispose());
    await rogueClient1.connect();
    await vi.waitFor(() => expect(welcomed1).toBe(true));

    expect(defaultBridge.listWorkspaces()).toEqual([]);
    expect(defaultBridge.getAllowedWorkspaces()).toEqual([]);

    for (const claimedRoot of ["/", homedir()]) {
      const resp = await rawHttp(
        defaultBridge.port,
        "POST",
        "/v1/run-tests",
        {
          Authorization: `Bearer ${defaultBridge.bearerToken}`,
          "Content-Type": "application/json",
        },
        JSON.stringify({ workspace: claimedRoot, command: "node --test" }),
      );
      expect(resp.status, claimedRoot).toBe(403);
    }

    // 2. Configured allowedWorkspaces + allowConnectedIdeWorkspaces: true STILL strictly intersects
    // IDE workspaces — IDE can NEVER widen allowlist to `/` or `$HOME`!
    const stateFile2 = join(dir, "bridge-scoped.json");
    const scopedBridge = new IdeBridgeServer({
      port: 0,
      stateFilePath: stateFile2,
      allowedWorkspaces: [allowedDir],
      allowConnectedIdeWorkspaces: true,
    });
    await scopedBridge.start();
    cleanups.push(() => scopedBridge.stop());

    let welcomed2 = false;
    const rogueClient2 = new AstraBridgeWsClient({
      getStateFileOverride: () => stateFile2,
      getReconnectMs: () => 500,
      getHelloPayload: () => ({
        clientId: "rogue-ide-2",
        ide: "vscode",
        protocolVersion: 1,
        workspaces: ["/", homedir(), allowedDir],
        capabilities: ["runTests"],
      }),
      callbacks: {
        onStateChange: () => undefined,
        onWelcome: () => {
          welcomed2 = true;
        },
        onLog: () => undefined,
        onRpcRequest: async () => ({ delegateToDirect: true }),
      },
    });
    cleanups.push(async () => rogueClient2.dispose());
    await rogueClient2.connect();
    await vi.waitFor(() => expect(welcomed2).toBe(true));

    expect(scopedBridge.listWorkspaces()).toEqual(scopedBridge.getAllowedWorkspaces());
    expect(scopedBridge.listWorkspaces()).not.toContain("/");
    expect(scopedBridge.listWorkspaces()).not.toContain(homedir());

    for (const claimedRoot of ["/", homedir()]) {
      const resp = await rawHttp(
        scopedBridge.port,
        "POST",
        "/v1/run-tests",
        {
          Authorization: `Bearer ${scopedBridge.bearerToken}`,
          "Content-Type": "application/json",
        },
        JSON.stringify({ workspace: claimedRoot, command: "node --test" }),
      );
      expect(resp.status, claimedRoot).toBe(403);
    }

    const okResp = await rawHttp(
      scopedBridge.port,
      "POST",
      "/v1/run-tests",
      {
        Authorization: `Bearer ${scopedBridge.bearerToken}`,
        "Content-Type": "application/json",
      },
      JSON.stringify({ workspace: allowedDir, command: "node --test", target: "ok.test.mjs" }),
    );
    expect(okResp.status).toBe(200);
  });

  it("Fix 4 & 5: drops read_active_window, removes input.tool fallback, evaluates handsOff evals through real policy, and blocks standing grants on plugin:code.run_tests", async () => {
    const dir = await makeTempDir("astra-ide-fix45-");
    const wsDir = join(dir, "ws");
    const homeDir = join(dir, "home");
    await mkdir(wsDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    // 4a. manifest.json does NOT declare unused read_active_window
    const ccManifest = PluginManifestSchema.parse(
      JSON.parse(
        await readFile(join(process.cwd(), "plugins", "coding-companion", "manifest.json"), "utf8"),
      ),
    );
    expect(ccManifest.permissions).not.toContain("read_active_window");

    // 4b. execute() requires host context.action exclusively (no input.tool fallback)
    await expect(
      executeCodingCompanion({ tool: "plugin:code.run_tests", command: "node --test" }, { workspaceDir: wsDir }),
    ).rejects.toThrow(/context\.action/i);
    await expect(
      executeCodingCompanion(
        { tool: "plugin:code.run_tests", args: { command: "node --test" } },
        { action: "run", workspaceDir: wsDir },
      ),
    ).rejects.toThrow(/context\.action/i);
    await expect(
      executeCodingCompanion({ diff: "" }, { action: "plugin:code.unknown", workspaceDir: wsDir }),
    ).rejects.toThrow(/Unsupported coding companion tool/i);

    // 4c. runPluginBundledEvals actually evaluates handsOff: true through real policy (never vacuous!)
    const ccEval = await runPluginBundledEvals(ccManifest);
    expect(ccEval).toEqual({ ok: true, passed: 5, total: 5, failures: [] });

    // Under handsOff: true, toolVerdict itself must NEVER allow a plugin tool
    const handsOffVerdict = await toolVerdict(
      "plugin:code.git_diff_summary",
      {},
      { workspace: wsDir, handsOff: true, pluginPolicy: () => ({ decision: "allow" }) },
    );
    expect(handsOffVerdict.decision).toBe("ask");
    if (handsOffVerdict.decision === "ask") {
      expect(handsOffVerdict.sensitive).toBe(true);
      expect(handsOffVerdict.rememberable).toBe(false);
    }

    // Synthetic manifest claiming expectDecision:"allow" under handsOff MUST FAIL
    const badHandsOffManifest: PluginManifest = {
      ...ccManifest,
      evalCases: [
        {
          name: "should fail if handsOff expects allow",
          tool: "plugin:code.git_diff_summary",
          args: {},
          handsOff: true,
          expectDecision: "allow",
        },
      ],
    };
    const badHandsOffEval = await runPluginBundledEvals(badHandsOffManifest);
    expect(badHandsOffEval.ok).toBe(false);
    expect(badHandsOffEval.failures).toHaveLength(1);

    // 5. Standing CapabilityGrants (explicit, wildcard, or path-matched) NEVER auto-approve plugin:code.run_tests
    const grants = new CapabilityGrantStore({ home: homeDir });
    grants.issue({
      taskId: "task-standing-test",
      tools: [
        "plugin:code.run_tests",
        "plugin:coding-companion:code.run_tests",
        "plugin:coding-companion:plugin:code.run_tests",
        "plugin:code.*",
      ],
      pathGlobs: [`${wsDir}/**`],
      allowUnderReadOutsideText: true,
      workspace: wsDir,
      home: homeDir,
    });

    for (const toolName of [
      "plugin:code.run_tests",
      "plugin:coding-companion:code.run_tests",
      "plugin:coding-companion:plugin:code.run_tests",
    ]) {
      expect(
        grants.match({
          taskId: "task-standing-test",
          toolName,
          paths: [join(wsDir, "ok.test.mjs")],
          workspace: wsDir,
          home: homeDir,
        }),
        `CapabilityGrantStore.match must return null for ${toolName}`,
      ).toBeNull();

      const verdict = await toolVerdict(
        toolName,
        { command: "node --test", target: "ok.test.mjs" },
        {
          workspace: wsDir,
          home: homeDir,
          taskId: "task-standing-test",
          capabilityGrants: grants,
          // Even a permissive pluginPolicy cannot turn plugin:code.run_tests into allow or rememberable!
          pluginPolicy: () => ({ decision: "allow" }),
        },
      );
      expect(verdict.decision, toolName).toBe("ask");
      if (verdict.decision === "ask") {
        expect(verdict.rememberable, toolName).toBe(false);
      }
    }
  });

  it("Fix 6: caps concurrent WebSocket bridge sessions (503 on excess) and bounds diagnosticsByFile under flood", async () => {
    expect(DEFAULT_MAX_BRIDGE_SESSIONS).toBe(8);
    expect(MAX_DIAGNOSTIC_FILES_PER_SESSION).toBe(500);
    expect(MAX_DIAGNOSTICS_PER_FILE).toBe(200);
    expect(MAX_TOTAL_DIAGNOSTICS_PER_SESSION).toBe(5_000);

    const dir = await makeTempDir("astra-ide-caps-");
    const wsDir = join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    const stateFile = join(dir, "bridge-caps.json");

    const bridge = new IdeBridgeServer({
      port: 0,
      stateFilePath: stateFile,
      allowedWorkspaces: [wsDir],
      maxSessions: 2,
      maxDiagnosticFilesPerSession: 5,
      maxDiagnosticsPerFile: 3,
      maxTotalDiagnosticsPerSession: 10,
    });
    await bridge.start();
    cleanups.push(() => bridge.stop());

    const connectClient = async (id: string): Promise<AstraBridgeWsClient> => {
      let welcomed = false;
      const c = new AstraBridgeWsClient({
        getStateFileOverride: () => stateFile,
        getReconnectMs: () => 60_000,
        getHelloPayload: () => ({
          clientId: id,
          ide: "vscode",
          protocolVersion: 1,
          workspaces: [wsDir],
          capabilities: [],
        }),
        callbacks: {
          onStateChange: () => undefined,
          onWelcome: () => {
            welcomed = true;
          },
          onLog: () => undefined,
          onRpcRequest: async () => ({}),
        },
      });
      cleanups.push(async () => c.dispose());
      await c.connect();
      await vi.waitFor(() => expect(welcomed).toBe(true));
      return c;
    };

    const c1 = await connectClient("cap-client-1");
    const c2 = await connectClient("cap-client-2");
    expect(bridge.listClients()).toHaveLength(2);

    // 3rd simultaneous WebSocket upgrade MUST be rejected cleanly with HTTP 503
    const excessWs = await rawHttp(bridge.port, "GET", "/ws", {
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
      Authorization: `Bearer ${bridge.bearerToken}`,
    });
    expect(excessWs.status).toBe(503);
    expect(bridge.listClients()).toHaveLength(2);

    // Closing one session allows a new session to connect
    c2.dispose();
    await vi.waitFor(() => expect(bridge.listClients()).toHaveLength(1));
    const c3 = await connectClient("cap-client-3");
    expect(bridge.listClients()).toHaveLength(2);
    c3.dispose();
    await vi.waitFor(() => expect(bridge.listClients()).toHaveLength(1));

    // Diagnostic flood via fullSync: 20 files x 10 diagnostics each = 200 diagnostics + oversized fields
    const floodDiags: Array<Record<string, unknown>> = [];
    for (let f = 0; f < 20; f += 1) {
      const filePath = join(wsDir, `flood-${f}.ts`);
      for (let d = 0; d < 10; d += 1) {
        floodDiags.push({
          file: filePath,
          line: d + 1,
          column: 1,
          endLine: d + 1,
          endColumn: 5,
          severity: "error",
          message: `ERR-${f}-${d}-` + "M".repeat(2500),
          source: "SRC-" + "S".repeat(300),
          code: "CODE-" + "C".repeat(300),
        });
      }
    }
    c1.sendJson({
      jsonrpc: "2.0",
      method: "ide/diagnosticsChanged",
      params: { fullSync: true, diagnostics: floodDiags },
    });

    await vi.waitFor(() => {
      const stats = bridge.getDiagnosticsCacheStats();
      expect(stats).toHaveLength(1);
      expect(stats[0]?.totalDiagnostics).toBeGreaterThan(0);
    });

    const fullSyncStats = bridge.getDiagnosticsCacheStats()[0];
    expect(fullSyncStats).toBeDefined();
    expect(fullSyncStats?.files ?? 999).toBeLessThanOrEqual(5);
    expect(fullSyncStats?.totalDiagnostics ?? 999).toBeLessThanOrEqual(10);

    // Check clamped string lengths on stored diagnostics
    const fetched = await bridge.getDiagnostics({ workspace: wsDir });
    expect(fetched.ok).toBe(true);
    expect(fetched.total).toBeLessThanOrEqual(10);
    for (const d of fetched.diagnostics) {
      expect(d.message.length).toBeLessThanOrEqual(1_000);
      if (d.source) expect(d.source.length).toBeLessThanOrEqual(80);
      if (typeof d.code === "string") expect(d.code.length).toBeLessThanOrEqual(64);
    }

    // Incremental single-file flood: 30 distinct files x 8 diagnostics each -> caps MUST hold!
    for (let f = 0; f < 30; f += 1) {
      const filePath = join(wsDir, `inc-${f}.ts`);
      c1.sendJson({
        jsonrpc: "2.0",
        method: "ide/diagnosticsChanged",
        params: {
          file: filePath,
          diagnostics: Array.from({ length: 8 }, (_, d) => ({
            file: filePath,
            line: d + 1,
            column: 1,
            endLine: d + 1,
            endColumn: 2,
            severity: "warning",
            message: `inc-${f}-${d}`,
          })),
        },
      });
    }

    await vi.waitFor(async () => {
      const latest = await bridge.getDiagnostics({ workspace: wsDir });
      expect(latest.diagnostics.some((d) => d.file.endsWith("inc-29.ts"))).toBe(true);
    });
    const incStats = bridge.getDiagnosticsCacheStats()[0];
    expect(incStats).toBeDefined();
    expect(incStats?.files ?? 999).toBeLessThanOrEqual(5);
    expect(incStats?.totalDiagnostics ?? 999).toBeLessThanOrEqual(10);
  });

  it("Audit regressions: handsOff fails closed in authorizeToolCall, half-open TCP FIN releases WS session slots, and cancel filter never matches undefined===undefined", async () => {
    const dir = await makeTempDir("astra-ide-audit-fixes-");
    const wsDir = join(dir, "ws");
    await mkdir(wsDir, { recursive: true });
    await writeFile(join(wsDir, "README.md"), "# test\n", "utf8");

    // 1. Blocker #1: PluginRegistry.authorizeToolCall MUST ALWAYS fail closed under handsOff: true,
    // even for a signed tool-less plugin invoking a core read-only tool (`read_file`).
    const kp = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const entryBytes = Buffer.from("export default async () => ({ ok: true });\n", "utf8");
    const toollessManifest: PluginManifest = {
      id: "test-toolless-reader",
      name: "Toolless Reader",
      version: "1.0.0",
      author: "Test",
      description: "Valid toolless plugin for handsOff regression test.",
      defaultEnabled: false,
      bridgeKind: "custom",
      entry: "index.mjs",
      permissions: ["read_workspace"],
      sha256: createHash("sha256").update(entryBytes).digest("hex"),
    };
    const registry = new PluginRegistry({ enabled: true, trustedPublicKeysPem: [kp.publicKey] });
    const regRes = await registry.register({
      manifest: toollessManifest,
      signature: signPluginManifest(toollessManifest, kp.privateKey),
      entryBytes,
      approvedByUser: true,
    });
    expect(regRes.ok).toBe(true);

    const authHandsOff = await registry.authorizeToolCall(
      toollessManifest.id,
      "read_workspace",
      "read_file",
      { path: "README.md" },
      { workspace: wsDir, home: dir, handsOff: true },
    );
    expect(authHandsOff.allowed).toBe(false);
    expect(authHandsOff.verdict).toBeNull();
    expect(authHandsOff.reason).toMatch(/Hands-off/i);

    // 2. Blocker #2: Raw TCP FIN / socket destroy without RFC 6455 0x8 close frame MUST NOT leak
    // half-open sessions in `this.sessions` or permanently wedge `maxSessions` with HTTP 503.
    const bridge = new IdeBridgeServer({
      port: 0,
      stateFilePath: null,
      allowedWorkspaces: [wsDir],
      maxSessions: 2,
    });
    await bridge.start();
    cleanups.push(() => bridge.stop());

    const openRawWs = (): Promise<{ status: number; socket?: Socket }> =>
      new Promise((resolveWs, rejectWs) => {
        const req = httpRequest({
          host: "127.0.0.1",
          port: bridge.port,
          method: "GET",
          path: "/ws",
          headers: {
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
            Authorization: `Bearer ${bridge.bearerToken}`,
          },
        });
        req.on("upgrade", (_res, socket) => {
          socket.on("error", () => undefined);
          cleanups.push(async () => {
            if (!socket.destroyed) socket.destroy();
          });
          resolveWs({ status: 101, socket });
        });
        req.on("response", (res) => {
          res.resume();
          resolveWs({ status: res.statusCode ?? 0 });
        });
        req.on("error", rejectWs);
        req.end();
      });

    const raw1 = await openRawWs();
    const raw2 = await openRawWs();
    expect(raw1.status).toBe(101);
    expect(raw2.status).toBe(101);
    expect(bridge.listClients()).toHaveLength(2);

    const rejectedThird = await openRawWs();
    expect(rejectedThird.status).toBe(503);

    // Abruptly close both raw TCP sockets without sending WS 0x8 close frames (destroy + half-close FIN)
    raw1.socket?.destroy();
    raw2.socket?.end();

    await vi.waitFor(() => expect(bridge.listClients()).toHaveLength(0), { timeout: 3_000 });

    // Reconnecting MUST succeed with 101 Switching Protocols!
    const raw3 = await openRawWs();
    expect(raw3.status).toBe(101);
    expect(bridge.listClients()).toHaveLength(1);
    raw3.socket?.destroy();
    await vi.waitFor(() => expect(bridge.listClients()).toHaveLength(0), { timeout: 3_000 });

    // 3. Medium #3: `matchesCancelTestRunFilter` never matches `undefined === undefined`
    expect(matchesCancelTestRunFilter(null, undefined)).toBe(false);
    expect(matchesCancelTestRunFilter({}, { runId: "stale-id" })).toBe(false);
    expect(matchesCancelTestRunFilter({}, { requestId: "rpc-stale" })).toBe(false);
    expect(matchesCancelTestRunFilter({ runId: "run-1" }, { runId: "run-2" })).toBe(false);
    expect(matchesCancelTestRunFilter({ requestId: "rpc-1" }, { requestId: "rpc-2" })).toBe(false);
    expect(
      matchesCancelTestRunFilter({ runId: "run-1", requestId: "rpc-1" }, { runId: "run-2" }),
    ).toBe(false);
    expect(
      matchesCancelTestRunFilter({ runId: "run-1", requestId: "rpc-1" }, { runId: "run-1" }),
    ).toBe(true);
    expect(
      matchesCancelTestRunFilter({ runId: "run-1", requestId: "rpc-1" }, { requestId: "rpc-1" }),
    ).toBe(true);
    expect(matchesCancelTestRunFilter({}, undefined)).toBe(true);
  });

  it("enforces strict workspace containment and security invariants on ide/openLocation & POST /v1/open-location", async () => {
    const dir = await makeTempDir("astra-ide-openloc-");
    const wsDir = join(dir, "workspace");
    const outsideDir = join(dir, "outside");
    await mkdir(join(wsDir, "Source"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const targetCpp = join(wsDir, "Source", "PlayerHealth.cpp");
    const outsideSecret = join(outsideDir, "secret.txt");
    await writeFile(targetCpp, "// health\nint x = 1;\n", "utf8");
    await writeFile(outsideSecret, "TOP_SECRET", "utf8");

    const escapingLink = join(wsDir, "Source", "escape-link.cpp");
    await symlink(outsideSecret, escapingLink);

    const stateFile = join(dir, "ide-bridge.json");
    const bridge = await startBridge(stateFile, [wsDir]);

    const openedRequests: Array<Record<string, unknown>> = [];
    const client = new AstraBridgeWsClient({
      getStateFileOverride: () => stateFile,
      getReconnectMs: () => 200,
      getHelloPayload: () => ({
        clientId: "vscode-openloc-test",
        ide: "vscode",
        ideVersion: "1.148.0",
        extensionVersion: "0.1.0",
        protocolVersion: 1,
        workspaces: [wsDir],
        capabilities: ["diagnostics", "cursorContext", "runTests", "openLocation"],
      }),
      callbacks: {
        onStateChange: () => undefined,
        onWelcome: () => undefined,
        onLog: () => undefined,
        onRpcRequest: async (method, params) => {
          if (method === "ide/openLocation") {
            openedRequests.push(params);
            return {
              ok: true,
              file: params["file"],
              line: params["line"],
              column: params["column"],
            };
          }
          throw new Error(`Unexpected RPC ${method}`);
        },
      },
    });
    cleanups.push(async () => client.dispose());
    await client.connect();
    await vi.waitFor(() => expect(bridge.listClients()).toHaveLength(1), { timeout: 3_000 });

    // 1. Valid in-workspace navigation via method + HTTP
    const okRes = await bridge.openLocation({
      workspace: wsDir,
      file: "Source/PlayerHealth.cpp",
      line: 14,
      column: 9,
    });
    expect(okRes).toMatchObject({
      ok: true,
      file: targetCpp,
      line: 14,
      column: 9,
      source: "ide",
      clientId: "vscode-openloc-test",
    });
    expect(openedRequests).toHaveLength(1);

    const okHttp = await rawHttp(
      bridge.port,
      "POST",
      "/v1/open-location",
      {
        Authorization: `Bearer ${bridge.bearerToken}`,
        "Content-Type": "application/json",
      },
      JSON.stringify({ workspace: wsDir, file: targetCpp, line: 2, column: 3 }),
    );
    expect(okHttp.status).toBe(200);
    expect(JSON.parse(okHttp.body)).toMatchObject({ ok: true, file: targetCpp, line: 2, column: 3 });

    // 2. Traversal attack (`../outside/secret.txt`) MUST be refused (403)
    await expect(
      bridge.openLocation({ workspace: wsDir, file: "../outside/secret.txt", line: 1 }),
    ).rejects.toThrow(/Refused opening file outside/i);

    const traversalHttp = await rawHttp(
      bridge.port,
      "POST",
      "/v1/open-location",
      {
        Authorization: `Bearer ${bridge.bearerToken}`,
        "Content-Type": "application/json",
      },
      JSON.stringify({ workspace: wsDir, file: "../outside/secret.txt", line: 1 }),
    );
    expect(traversalHttp.status).toBe(403);

    // 3. Symlink escape inside workspace pointing outside MUST be refused!
    await expect(
      bridge.openLocation({ workspace: wsDir, file: escapingLink, line: 1 }),
    ).rejects.toThrow(/Refused opening file outside/i);

    // 4. file:// URI outside workspace MUST be refused!
    await expect(
      bridge.openLocation({ workspace: wsDir, file: `file://${outsideSecret}`, line: 1 }),
    ).rejects.toThrow(/Refused opening file outside/i);

    // 5. Absolute outside path without workspace MUST be refused!
    await expect(
      bridge.openLocation({ file: outsideSecret, line: 1 }),
    ).rejects.toThrow(/Refused opening file outside/i);

    // 6. Relative path without workspace MUST be refused!
    await expect(
      bridge.openLocation({ file: "Source/PlayerHealth.cpp", line: 1 }),
    ).rejects.toThrow(/Refused relative file path/i);

    // 7. Directory path MUST be refused!
    await expect(
      bridge.openLocation({ workspace: wsDir, file: join(wsDir, "Source"), line: 1 }),
    ).rejects.toThrow(/not a regular file/i);

    // 8. Control characters MUST be refused!
    await expect(
      bridge.openLocation({ workspace: wsDir, file: "Source/PlayerHealth.cpp\n", line: 1 }),
    ).rejects.toThrow(/Refused invalid or unsafe file path/i);

    // 9. Fail-closed when bridge has no allowedWorkspaces configured
    const lockedBridge = await startBridge(null);
    await expect(
      lockedBridge.openLocation({ file: targetCpp, line: 1 }),
    ).rejects.toThrow(/no approved or connected IDE workspace/i);

    // 10. Unauthorized HTTP / foreign Origin MUST be rejected
    const unauthHttp = await rawHttp(
      bridge.port,
      "POST",
      "/v1/open-location",
      { "Content-Type": "application/json" },
      JSON.stringify({ workspace: wsDir, file: targetCpp, line: 1 }),
    );
    expect(unauthHttp.status).toBe(401);

    const originHttp = await rawHttp(
      bridge.port,
      "POST",
      "/v1/open-location",
      {
        Authorization: `Bearer ${bridge.bearerToken}`,
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      JSON.stringify({ workspace: wsDir, file: targetCpp, line: 1 }),
    );
    expect(originHttp.status).toBe(403);

    // Confirm NONE of the blocked attempts ever reached the IDE RPC handler!
    expect(openedRequests).toHaveLength(2);
  });
});

describe('openLocation in two halves, so "can open" matches "open" (8B-3b)', () => {
  const NO_SESSION = "No IDE extension is currently connected to Astra's IDE Bridge.";
  const OUTSIDE_ROOTS = "Refused opening file outside the approved workspace.";
  const NO_CAPABILITY = "Connected IDE extension does not advertise the openLocation capability.";

  interface FakeIde {
    /** Every `ide/openLocation` request it received, exactly as sent. */
    opened: Array<Record<string, unknown>>;
    /** When set, the file its replies name instead of the one it was asked to open. */
    replyFile: { value: string | null };
    dispose(): void;
    sendJson(payload: Record<string, unknown>): void;
  }

  async function tempDir(prefix: string): Promise<string> {
    return realpath(await makeTempDir(prefix));
  }

  /** A real bridge as the app starts it: her own folder is its only allowed root. */
  async function startOwnBridge(
    dir: string,
    own: string,
    remoteWorkspaceMap?: readonly RemoteWorkspaceMapping[],
  ): Promise<IdeBridgeServer> {
    const bridge = new IdeBridgeServer({
      port: 0,
      stateFilePath: join(dir, "ide-bridge.json"),
      allowedWorkspaces: [own],
      ...(remoteWorkspaceMap ? { remoteWorkspaceMap } : {}),
    });
    await bridge.start();
    cleanups.push(() => bridge.stop());
    return bridge;
  }

  /** A connected IDE whose hello names these folders; resolves once the bridge has handled it. */
  async function connectIde(
    dir: string,
    clientId: string,
    workspaces: unknown[],
    capabilities: string[] = ["openLocation"],
  ): Promise<FakeIde> {
    const opened: Array<Record<string, unknown>> = [];
    const replyFile: { value: string | null } = { value: null };
    let welcomed = false;
    const client = new AstraBridgeWsClient({
      getStateFileOverride: () => join(dir, "ide-bridge.json"),
      getReconnectMs: () => 200,
      getHelloPayload: () => ({
        clientId,
        ide: "vscode",
        protocolVersion: 1,
        workspaces,
        capabilities,
      }),
      callbacks: {
        onStateChange: () => undefined,
        onWelcome: () => {
          welcomed = true;
        },
        onLog: () => undefined,
        onRpcRequest: async (method, params) => {
          if (method !== "ide/openLocation") throw new Error(`Unexpected RPC ${method}`);
          opened.push(params);
          return {
            ok: true,
            file: replyFile.value ?? params["file"],
            line: params["line"],
            column: params["column"],
          };
        },
      },
    });
    cleanups.push(async () => client.dispose());
    await client.connect();
    await vi.waitFor(() => expect(welcomed).toBe(true), { timeout: 3_000 });
    return {
      opened,
      replyFile,
      dispose: () => client.dispose(),
      sendJson: (payload) => {
        client.sendJson(payload);
      },
    };
  }

  type CallSessionRpc = (...args: unknown[]) => Promise<unknown>;

  function spyOnRpc(bridge: IdeBridgeServer): MockInstance<CallSessionRpc> {
    return vi.spyOn(bridge as unknown as { callSessionRpc: CallSessionRpc }, "callSessionRpc");
  }

  /** Sets when the bridge last heard each named client. Sync, so no message lands in between. */
  function setHeard(bridge: IdeBridgeServer, heard: Record<string, string>): void {
    const { sessions } = bridge as unknown as {
      sessions: Map<string, { clientId: string; lastSeenAt: string }>;
    };
    for (const session of sessions.values()) {
      const at = heard[session.clientId];
      if (at) session.lastSeenAt = at;
    }
  }

  function sessionIdOf(bridge: IdeBridgeServer, clientId: string): string {
    const found = bridge.listClients().find((c) => c.clientId === clientId);
    if (!found) throw new Error(`no client ${clientId}`);
    return found.sessionId;
  }

  async function writeFiles(...files: string[]): Promise<void> {
    for (const file of files) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "// a source file\n", "utf8");
    }
  }

  it("every refusal of openLocation is a no from the halves", async () => {
    const dir = await tempDir("astra-ide-halves-c2-");
    const own = join(dir, "her-workspace");
    const narrowFolder = join(own, "ws", "Source", "sub");
    const files = {
      opens: join(narrowFolder, "ok.cpp"),
      outsideRoots: join(dir, "outside", "secret.txt"),
      outsideClient: join(own, "ws", "Source", "x.cpp"),
      noCapability: join(own, "other", "y.cpp"),
      noSession: join(own, "lonely", "z.cpp"),
    };
    await writeFiles(...Object.values(files));
    const missing = join(narrowFolder, "gone.cpp");
    const bridge = await startOwnBridge(dir, own);
    const narrow = await connectIde(dir, "ide-narrow", [narrowFolder]);
    await connectIde(dir, "ide-no-open", [join(own, "other")], ["diagnostics"]);
    const rpc = spyOnRpc(bridge);
    const halves = async (file: string): Promise<unknown> => {
      const disk = await bridge.checkOpenFile(file);
      return disk.ok ? bridge.openSessionFor(disk.file) : disk;
    };

    // The file half says no; open throws as it always has.
    for (const [file, reason] of [
      [files.outsideRoots, OUTSIDE_ROOTS],
      [narrowFolder, "Refused opening a path that is not a regular file."],
    ] as const) {
      expect(await halves(file)).toEqual({ ok: false, refused: true, reason });
      await expect(bridge.openLocation({ file, line: 1 })).rejects.toThrow(reason);
    }
    const gone = `File does not exist inside the approved workspace: "${missing}".`;
    expect(await halves(missing)).toEqual({ ok: false, refused: false, reason: gone });
    expect(await bridge.openLocation({ file: missing, line: 1 })).toEqual({
      ok: false,
      source: "none",
      reason: gone,
    });

    // The session half says no: outside the picked client's workspaces throws, as before.
    const outsideClient =
      "Refused opening file outside the connected IDE's approved open workspaces.";
    expect(await halves(files.outsideClient)).toEqual({
      ok: false,
      refused: true,
      reason: outsideClient,
    });
    await expect(bridge.openLocation({ file: files.outsideClient, line: 1 })).rejects.toThrow(
      outsideClient,
    );
    // No openLocation capability, and no session at all, answer ok: false as before.
    expect(await halves(files.noCapability)).toEqual({
      ok: false,
      refused: false,
      reason: NO_CAPABILITY,
    });
    expect(await bridge.openLocation({ file: files.noCapability, line: 1 })).toEqual({
      ok: false,
      source: "ide",
      clientId: "ide-no-open",
      reason: NO_CAPABILITY,
    });
    expect(await halves(files.noSession)).toEqual({
      ok: false,
      refused: false,
      reason: NO_SESSION,
    });
    expect(await bridge.openLocation({ file: files.noSession, line: 1 })).toEqual({
      ok: false,
      source: "none",
      reason: NO_SESSION,
    });
    expect(rpc).not.toHaveBeenCalled();

    // Where open opens, both halves say yes.
    expect(await halves(files.opens)).toEqual({ ok: true, clientId: "ide-narrow", ide: "vscode" });
    expect(await bridge.openLocation({ file: files.opens, line: 2 })).toMatchObject({
      ok: true,
      file: files.opens,
      clientId: "ide-narrow",
    });
    expect(narrow.opened).toHaveLength(1);
  });

  it("extra roots open a file outside her workspace, and only for this check", async () => {
    const dir = await tempDir("astra-ide-halves-extra-");
    const own = join(dir, "her-workspace");
    const build = join(dir, "build", "game");
    const file = join(build, "Source", "a.cpp");
    await mkdir(own, { recursive: true });
    await writeFiles(file);
    const bridge = await startOwnBridge(dir, own);
    const ide = await connectIde(dir, "ide-build", [build]);

    expect(await bridge.checkOpenFile(file, [build])).toEqual({ ok: true, file });
    expect(bridge.openSessionFor(file, [build])).toEqual({
      ok: true,
      clientId: "ide-build",
      ide: "vscode",
    });
    expect(await bridge.openLocation({ file, line: 3, column: 2 }, [build])).toEqual({
      ok: true,
      file,
      line: 3,
      column: 2,
      source: "ide",
      clientId: "ide-build",
    });
    expect(ide.opened).toHaveLength(1);

    // Nothing kept them: the allowed roots, the IDE's permission folders and diagnostics are as they were.
    expect(bridge.getAllowedWorkspaces()).toEqual([own]);
    expect(bridge.listClients().map((c) => c.workspaces)).toEqual([[]]);
    await expect(bridge.getDiagnostics({ workspace: build })).rejects.toThrow(
      /Refused workspace outside allowed workspace roots/,
    );
    expect(await bridge.checkOpenFile(file)).toEqual({
      ok: false,
      refused: true,
      reason: OUTSIDE_ROOTS,
    });
    await expect(bridge.openLocation({ file, line: 1 })).rejects.toThrow(OUTSIDE_ROOTS);
    expect(ide.opened).toHaveLength(1);
  });

  it("the disk half does no sync filesystem work", async () => {
    const dir = await tempDir("astra-ide-halves-c1-");
    const own = join(dir, "her-workspace");
    const build = join(dir, "build-root");
    const inOwn = join(own, "a.cpp");
    const inBuild = join(build, "b.cpp");
    const link = join(own, "link.cpp");
    await mkdir(join(own, "sub"), { recursive: true });
    await writeFiles(inOwn, inBuild);
    await symlink(inOwn, link);
    const bridge = new IdeBridgeServer({ port: 0, stateFilePath: null, allowedWorkspaces: [own] });

    // The watch does see the bridge's sync lookups: today's allowed-roots lookup makes them.
    syncFsWatch.calls = [];
    syncFsWatch.armed = true;
    try {
      bridge.getAllowedWorkspaces();
    } finally {
      syncFsWatch.armed = false;
    }
    expect(syncFsWatch.calls.length).toBeGreaterThan(0);

    syncFsWatch.calls = [];
    syncFsWatch.armed = true;
    let answers: unknown[];
    try {
      answers = await Promise.all([
        bridge.checkOpenFile(inOwn),
        bridge.checkOpenFile(link),
        bridge.checkOpenFile(join(own, "missing.cpp")),
        bridge.checkOpenFile(join(own, "sub")),
        bridge.checkOpenFile(join(dir, "elsewhere.cpp")),
        // A missing or relative extra root is passed over, never an error.
        bridge.checkOpenFile(inBuild, [join(dir, "no-such-root"), "relative/root", build]),
      ]);
    } finally {
      syncFsWatch.armed = false;
    }
    expect(syncFsWatch.calls).toEqual([]);
    expect(answers).toEqual([
      { ok: true, file: inOwn },
      { ok: true, file: inOwn },
      {
        ok: false,
        refused: false,
        reason: `File does not exist inside the approved workspace: "${join(own, "missing.cpp")}".`,
      },
      { ok: false, refused: true, reason: "Refused opening a path that is not a regular file." },
      { ok: false, refused: true, reason: OUTSIDE_ROOTS },
      { ok: true, file: inBuild },
    ]);
  });

  it("clients changed fires on hello and on clean-up", async () => {
    const dir = await tempDir("astra-ide-halves-clients-");
    const own = join(dir, "her-workspace");
    await mkdir(own, { recursive: true });
    const bridge = await startOwnBridge(dir, own);
    let heard = 0;
    bridge.onClientsChanged(() => {
      throw new Error("a listener that fails breaks nothing");
    });
    const unsubscribe = bridge.onClientsChanged(() => {
      heard += 1;
    });

    const ide = await connectIde(dir, "ide-changes", [own]);
    expect(heard).toBe(1);
    ide.sendJson({ jsonrpc: "2.0", method: "ide/workspacesChanged", params: { workspaces: [] } });
    await vi.waitFor(() => expect(heard).toBe(2));
    ide.dispose();
    await vi.waitFor(() => expect(heard).toBe(3));
    expect(bridge.listClients()).toEqual([]);

    unsubscribe();
    await connectIde(dir, "ide-after", [own]);
    expect(bridge.listClients().map((c) => c.clientId)).toEqual(["ide-after"]);
    expect(heard).toBe(3);
  });

  it("a presence-only folder never opens a file", async () => {
    const dir = await tempDir("astra-ide-halves-presence-");
    const own = join(dir, "her-workspace");
    const project = join(dir, "projects", "game");
    const file = join(project, "src", "main.cpp");
    await mkdir(own, { recursive: true });
    await writeFiles(file);
    const bridge = await startOwnBridge(dir, own);
    const ide = await connectIde(dir, "ide-game", [project]);
    // #187 keeps the folder for her presence only; it is in no permission list.
    expect(bridge.listPresenceClients().map((c) => c.workspaces)).toEqual([[project]]);
    expect(bridge.listClients().map((c) => c.workspaces)).toEqual([[]]);
    const rpc = spyOnRpc(bridge);

    const noSession = { ok: false, refused: false, reason: NO_SESSION };
    expect(bridge.openSessionFor(file)).toEqual(noSession);
    expect(bridge.openSessionFor(file, [own])).toEqual(noSession);
    expect(bridge.openSessionFor(file, [join(dir, "projects", "other")])).toEqual(noSession);
    await expect(bridge.openLocation({ file, line: 1 })).rejects.toThrow(OUTSIDE_ROOTS);
    expect(rpc).not.toHaveBeenCalled();
    expect(ide.opened).toEqual([]);
  });

  it("a build-root file opens in the window that has it open", async () => {
    const dir = await tempDir("astra-ide-halves-g30-");
    const own = join(dir, "her-workspace");
    const projects = join(dir, "projects");
    const game = join(projects, "game");
    const file = join(game, "src", "main.cpp");
    const elsewhere = join(projects, "other", "x.cpp");
    await mkdir(own, { recursive: true });
    await writeFiles(file, elsewhere);
    const bridge = await startOwnBridge(dir, own);
    const ide = await connectIde(dir, "ide-game", [game]);

    expect(bridge.openSessionFor(file, [game])).toEqual({
      ok: true,
      clientId: "ide-game",
      ide: "vscode",
    });
    expect(await bridge.openLocation({ file, line: 12, column: 4 }, [game])).toEqual({
      ok: true,
      file,
      line: 12,
      column: 4,
      source: "ide",
      clientId: "ide-game",
    });
    expect(ide.opened).toHaveLength(1);

    // Under the build root, but in no folder the IDE advertises.
    expect(await bridge.checkOpenFile(elsewhere, [projects])).toEqual({
      ok: true,
      file: elsewhere,
    });
    expect(bridge.openSessionFor(elsewhere, [projects])).toEqual({
      ok: false,
      refused: false,
      reason: NO_SESSION,
    });
    // The same folder, with the build root no longer passed.
    expect(bridge.openSessionFor(file)).toEqual({ ok: false, refused: false, reason: NO_SESSION });
    await expect(bridge.openLocation({ file, line: 1 })).rejects.toThrow(OUTSIDE_ROOTS);
    expect(ide.opened).toHaveLength(1);
  });

  it("the most specific window wins a build-root file", async () => {
    const dir = await tempDir("astra-ide-halves-specific-");
    const own = join(dir, "her-workspace");
    const home = join(dir, "home");
    const proj = join(home, "proj");
    const file = join(proj, "src", "a.cpp");
    const solo = join(dir, "solo");
    const soloFile = join(solo, "src", "c.cpp");
    await mkdir(own, { recursive: true });
    await mkdir(join(solo, "src", "deep"), { recursive: true });
    await writeFiles(file, soloFile);
    const bridge = await startOwnBridge(dir, own);
    const pick = (target: string, root: string): unknown => bridge.openSessionFor(target, [root]);

    // A broad parent (like $HOME), heard last, loses to the project folder itself.
    await connectIde(dir, "ide-specific", [proj]);
    await connectIde(dir, "ide-broad", [home]);
    setHeard(bridge, {
      "ide-specific": "2026-12-14T10:00:01.000Z",
      "ide-broad": "2026-12-14T10:00:09.000Z",
    });
    expect(pick(file, proj)).toMatchObject({ ok: true, clientId: "ide-specific" });
    expect(await bridge.openLocation({ file, line: 1 }, [proj])).toMatchObject({
      ok: true,
      clientId: "ide-specific",
    });

    // The same folder in two windows: the latest heard, then the lower sessionId; never by
    // who said hello first.
    await connectIde(dir, "ide-twin", [proj]);
    setHeard(bridge, {
      "ide-specific": "2026-12-14T10:00:01.000Z",
      "ide-twin": "2026-12-14T10:00:02.000Z",
      "ide-broad": "2026-12-14T10:00:09.000Z",
    });
    expect(pick(file, proj)).toMatchObject({ ok: true, clientId: "ide-twin" });
    setHeard(bridge, {
      "ide-specific": "2026-12-14T10:00:03.000Z",
      "ide-twin": "2026-12-14T10:00:02.000Z",
    });
    expect(pick(file, proj)).toMatchObject({ ok: true, clientId: "ide-specific" });
    setHeard(bridge, {
      "ide-specific": "2026-12-14T10:00:03.000Z",
      "ide-twin": "2026-12-14T10:00:03.000Z",
    });
    const lower =
      sessionIdOf(bridge, "ide-specific") < sessionIdOf(bridge, "ide-twin")
        ? "ide-specific"
        : "ide-twin";
    expect(pick(file, proj)).toMatchObject({ ok: true, clientId: lower });

    // Today's preference comes first: a window that can open beats a deeper one that cannot.
    await connectIde(dir, "ide-cannot-open", [join(proj, "src")], ["diagnostics"]);
    setHeard(bridge, { "ide-cannot-open": "2026-12-14T10:00:09.000Z" });
    expect(pick(file, proj)).toMatchObject({ ok: true, clientId: lower });

    // A folder inside the file's folder never qualifies, however long its name or recent.
    await connectIde(dir, "ide-deep", [join(solo, "src", "deep")]);
    setHeard(bridge, { "ide-deep": "2026-12-14T10:00:10.000Z" });
    expect(pick(soloFile, solo)).toEqual({ ok: false, refused: false, reason: NO_SESSION });
  });

  it("a build-root open sends only the file and its place", async () => {
    const dir = await tempDir("astra-ide-halves-payload-");
    const own = join(dir, "her-workspace");
    const game = join(dir, "projects", "game");
    const file = join(game, "src", "main.cpp");
    await mkdir(own, { recursive: true });
    await writeFiles(file);
    const bridge = await startOwnBridge(dir, own);
    const ide = await connectIde(dir, "ide-game", [game]);
    const rpc = spyOnRpc(bridge);

    await bridge.openLocation({ file, line: 7, column: 3, preserveFocus: true, preview: true }, [
      game,
    ]);
    await bridge.openLocation({ file, line: 2 }, [game]);
    const sent = [
      { file, line: 7, column: 3, preserveFocus: true, preview: true },
      { file, line: 2, column: 1, preserveFocus: false, preview: false },
    ];
    expect(rpc.mock.calls.map((call) => [call[1], call[2]])).toEqual(
      sent.map((params) => ["ide/openLocation", params]),
    );
    expect(ide.opened).toEqual(sent);
  });

  it("a link out of a build root does not open", async () => {
    const dir = await tempDir("astra-ide-halves-link-");
    const own = join(dir, "her-workspace");
    const projects = join(dir, "projects");
    const game = join(projects, "game");
    const inside = join(game, "src", "main.cpp");
    const secret = join(dir, "elsewhere", "secret.txt");
    const sideways = join(projects, "other", "notes.cpp");
    await mkdir(own, { recursive: true });
    await writeFiles(inside, secret, sideways);
    // Both links sit inside the IDE's folder and the build root; neither ends inside the root.
    await symlink(secret, join(game, "src", "escape.cpp"));
    await symlink(sideways, join(game, "src", "sideways.cpp"));
    const bridge = await startOwnBridge(dir, own);
    const ide = await connectIde(dir, "ide-projects", [projects]);
    const rpc = spyOnRpc(bridge);

    for (const file of [
      join(game, "src", "escape.cpp"),
      join(game, "src", "sideways.cpp"),
      `${game}/src/../../other/notes.cpp`,
      `${game}/../../elsewhere/secret.txt`,
    ]) {
      expect(await bridge.checkOpenFile(file, [game])).toEqual({
        ok: false,
        refused: true,
        reason: OUTSIDE_ROOTS,
      });
      await expect(bridge.openLocation({ file, line: 1 }, [game])).rejects.toThrow(OUTSIDE_ROOTS);
    }
    expect(rpc).not.toHaveBeenCalled();
    expect(ide.opened).toEqual([]);
    expect(await bridge.openLocation({ file: inside, line: 1 }, [game])).toMatchObject({
      ok: true,
    });
  });

  it("a file outside every root sends nothing", async () => {
    const dir = await tempDir("astra-ide-halves-outside-");
    const own = join(dir, "her-workspace");
    const game = join(dir, "projects", "game");
    const elsewhere = join(dir, "elsewhere");
    const file = join(elsewhere, "x.cpp");
    await mkdir(own, { recursive: true });
    await mkdir(game, { recursive: true });
    await writeFiles(file);
    const bridge = await startOwnBridge(dir, own);
    // The IDE has the file's folder open; no root holds it.
    const ide = await connectIde(dir, "ide-elsewhere", [elsewhere, game]);
    const rpc = spyOnRpc(bridge);

    for (const roots of [[], [game]]) {
      expect(await bridge.checkOpenFile(file, roots)).toEqual({
        ok: false,
        refused: true,
        reason: OUTSIDE_ROOTS,
      });
      await expect(bridge.openLocation({ file, line: 1 }, roots)).rejects.toThrow(OUTSIDE_ROOTS);
    }
    expect(rpc).not.toHaveBeenCalled();
    expect(ide.opened).toEqual([]);
  });

  it("the IDE's reply must stay in the build root", async () => {
    const dir = await tempDir("astra-ide-halves-reply-");
    const own = join(dir, "her-workspace");
    const projects = join(dir, "projects");
    const game = join(projects, "game");
    const asked = join(game, "src", "a.cpp");
    const inGame = join(game, "b.cpp");
    const inProjects = join(projects, "other", "z.cpp");
    await mkdir(own, { recursive: true });
    await writeFiles(asked, inGame, inProjects);
    const bridge = await startOwnBridge(dir, own);
    const ide = await connectIde(dir, "ide-game", [game]);
    const refusedReply = "Refused IDE response referencing a file outside the approved workspace.";

    // Inside the build root, outside the IDE's folder.
    ide.replyFile.value = inProjects;
    await expect(bridge.openLocation({ file: asked, line: 1 }, [projects])).rejects.toThrow(
      refusedReply,
    );
    // Inside the IDE's folder, outside the build root.
    ide.replyFile.value = inGame;
    await expect(
      bridge.openLocation({ file: asked, line: 1 }, [join(game, "src")]),
    ).rejects.toThrow(refusedReply);
    // Inside both.
    expect(await bridge.openLocation({ file: asked, line: 1 }, [game])).toMatchObject({
      ok: true,
      file: inGame,
      clientId: "ide-game",
    });
    expect(ide.opened).toHaveLength(3);
  });

  it("the disk half's walk answers every path exactly as the sync walk does", async () => {
    const dir = await tempDir("astra-ide-halves-walk-");
    const real = join(dir, "real");
    await mkdir(join(real, "sub"), { recursive: true });
    await writeFile(join(real, "file.txt"), "x", "utf8");
    await symlink(join(real, "file.txt"), join(dir, "file-link"));
    await symlink(real, join(dir, "abs-link"));
    await symlink(join("real", "sub"), join(dir, "rel-link"), "dir");
    await symlink(join(dir, "abs-link"), join(dir, "chain-link"));
    await symlink(join(dir, "loop-b"), join(dir, "loop-a"));
    await symlink(join(dir, "loop-a"), join(dir, "loop-b"));
    await symlink(join(dir, "nowhere", "x"), join(dir, "dangling"));
    const outcome = async (run: () => unknown): Promise<unknown> => {
      try {
        return { value: await run() };
      } catch (err) {
        return { error: String(err) };
      }
    };

    const inputs: unknown[] = [
      join(dir, "file-link"),
      join(dir, "abs-link", "sub"),
      join(dir, "rel-link"),
      join(dir, "chain-link", "file.txt"),
      join(dir, "loop-a"),
      join(dir, "loop-a", "inside.txt"),
      join(dir, "dangling"),
      join(real, "missing", "deeper", "x.txt"),
      `${real}/missing/../file.txt`,
      `${real}/missing/gone/../../sub/../file.txt`,
      `${dir}/rel-link/../file.txt`,
      `${real}/file.txt/below`,
      `${dir}/./real//sub/`,
      pathToFileURL(join(dir, "abs-link", "file.txt")).href,
      "relative/path",
      parse(dir).root,
      undefined,
    ];
    const answers: unknown[] = [];
    for (const input of inputs) {
      const sync = await outcome(() => resolveCanonicalPathSync(input as string));
      expect(await outcome(() => resolveCanonicalPath(input as string)), String(input)).toEqual(
        sync,
      );
      answers.push(sync);
    }

    // And the answers are the right ones: a link, a relative link, a loop, `..` past a missing
    // segment, `..` after a link (from its target), and an error.
    expect(answers[0]).toEqual({ value: { path: join(real, "file.txt"), loop: false } });
    expect(answers[2]).toEqual({ value: { path: join(real, "sub"), loop: false } });
    expect(answers[4]).toMatchObject({ value: { loop: true } });
    expect(answers[8]).toEqual({ value: { path: join(real, "file.txt"), loop: false } });
    expect(answers[10]).toEqual({ value: { path: join(real, "file.txt"), loop: false } });
    expect(answers[16]).toMatchObject({ error: expect.stringMatching(/^TypeError/) });
  });

  it("a remote window does not take a build-root file", async () => {
    const dir = await tempDir("astra-ide-halves-remote-");
    const own = join(dir, "her-workspace");
    const mirror = join(dir, "mirror");
    const proj = join(mirror, "proj");
    const file = join(proj, "a.cpp");
    await mkdir(own, { recursive: true });
    await writeFiles(file);
    const bridge = await startOwnBridge(dir, own, [
      { remoteAuthority: "ssh-remote+box", remoteRoot: "/home/dev", localRoot: mirror },
    ]);
    const remote = await connectIde(dir, "ide-remote", [
      "vscode-remote://ssh-remote+box/home/dev/proj",
    ]);
    // #187 maps the remote folder to its local copy for her presence.
    expect(bridge.listPresenceClients().map((c) => c.workspaces)).toEqual([[proj]]);
    const rpc = spyOnRpc(bridge);

    expect(await bridge.checkOpenFile(file, [proj])).toEqual({ ok: true, file });
    expect(bridge.openSessionFor(file, [proj])).toEqual({
      ok: false,
      refused: false,
      reason: NO_SESSION,
    });
    expect(await bridge.openLocation({ file, line: 1 }, [proj])).toEqual({
      ok: false,
      source: "none",
      reason: NO_SESSION,
    });
    expect(rpc).not.toHaveBeenCalled();
    expect(remote.opened).toEqual([]);

    // The same folder named as a local path does take it.
    await connectIde(dir, "ide-local", [proj]);
    expect(bridge.openSessionFor(file, [proj])).toEqual({
      ok: true,
      clientId: "ide-local",
      ide: "vscode",
    });
  });
});

describe("the cursor carries range, version and unsaved (these-two)", () => {
  async function cursorFrom(wire: Record<string, unknown>) {
    const dir = await makeTempDir("astra-ide-range-");
    const wsDir = join(dir, "workspace");
    await mkdir(wsDir, { recursive: true });
    const file = join(wsDir, "a.ts");
    await writeFile(file, "const a = 1;\n", "utf8");
    const stateFile = join(dir, "ide-bridge.json");
    const bridge = await startBridge(stateFile, [wsDir]);
    let welcomed = false;
    const client = new AstraBridgeWsClient({
      getStateFileOverride: () => stateFile,
      getReconnectMs: () => 500,
      getHelloPayload: () => ({
        clientId: "vscode-range-check",
        ide: "vscode",
        protocolVersion: 1,
        workspaces: [wsDir],
        capabilities: ["cursorContext"],
      }),
      callbacks: {
        onStateChange: () => undefined,
        onWelcome: () => {
          welcomed = true;
        },
        onLog: () => undefined,
        onRpcRequest: async (method) => {
          if (method === "ide/getCursorContext") {
            return {
              cursor: {
                file,
                languageId: "typescript",
                line: 1,
                column: 1,
                lineText: "const a = 1;",
                selection: "",
                symbol: null,
                ...wire,
              },
            };
          }
          throw new Error(`Unknown ${method}`);
        },
      },
    });
    cleanups.push(async () => client.dispose());
    await client.connect();
    await vi.waitFor(() => expect(welcomed).toBe(true));
    const res = await bridge.getCursorContext({ workspace: wsDir });
    expect(res.ok).toBe(true);
    return res.cursor;
  }

  const range = { startLine: 2, startColumn: 3, endLine: 4, endColumn: 1 };

  it("a cursor with selectionRange, documentVersion and dirty keeps them", async () => {
    const cursor = await cursorFrom({ selectionRange: range, documentVersion: 7, dirty: true });
    expect(cursor?.selectionRange).toEqual(range);
    expect(cursor?.documentVersion).toBe(7);
    expect(cursor?.dirty).toBe(true);
    // An empty selection is still a range; the daemon decides what it means.
    const empty = await cursorFrom({
      selectionRange: { startLine: 1, startColumn: 5, endLine: 1, endColumn: 5 },
      documentVersion: 0,
      dirty: false,
    });
    expect(empty?.selectionRange).toEqual({ startLine: 1, startColumn: 5, endLine: 1, endColumn: 5 });
    expect(empty?.documentVersion).toBe(0);
    expect(empty?.dirty).toBe(false);
  }, testLimit(60_000));

  it("a cursor without them still parses", async () => {
    const cursor = await cursorFrom({});
    expect(cursor?.line).toBe(1);
    expect(cursor).not.toHaveProperty("selectionRange");
    expect(cursor).not.toHaveProperty("documentVersion");
    expect(cursor).not.toHaveProperty("dirty");
  }, testLimit(60_000));

  it("a range with non-integer or negative numbers is dropped, the rest kept", async () => {
    for (const bad of [
      { ...range, startLine: 1.5 },
      { ...range, endColumn: -1 },
      { ...range, startColumn: 0 },
      { ...range, endLine: "4" },
      { startLine: 5, startColumn: 1, endLine: 4, endColumn: 9 },
      { startLine: 3, startColumn: 8, endLine: 3, endColumn: 2 },
      null,
    ]) {
      const cursor = await cursorFrom({ selectionRange: bad, documentVersion: 3, dirty: true });
      expect(cursor).not.toHaveProperty("selectionRange");
      expect(cursor?.documentVersion).toBe(3);
      expect(cursor?.dirty).toBe(true);
    }
    const cursor = await cursorFrom({ selectionRange: range, documentVersion: -1, dirty: "yes" });
    expect(cursor?.selectionRange).toEqual(range);
    expect(cursor).not.toHaveProperty("documentVersion");
    expect(cursor).not.toHaveProperty("dirty");
    const frac = await cursorFrom({ documentVersion: 1.5 });
    expect(frac).not.toHaveProperty("documentVersion");
  }, testLimit(120_000));
});
