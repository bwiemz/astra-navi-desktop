import { generateKeyPairSync } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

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

import { registerIdeBridgeIpc } from "../src/main/ideBridgeIpc.ts";
import { AstraBridgeWsClient } from "../ide-bridge/vscode/src/bridgeClient.ts";
import { executeWorkspaceTests } from "../ide-bridge/vscode/src/testRunner.ts";
import { execute as executeCodingCompanion } from "../plugins/coding-companion/index.ts";
import { signBundledPlugins, verifyBundledPluginsOffline } from "../scripts/sign-plugins.ts";
import {
  defaultIdeBridgeStatePath,
  IdeBridgeServer,
  parseTestRunOutput,
  readIdeBridgeState,
  resolveSafeTestInvocation,
} from "../src/core/ideBridge.ts";
import { dataDir } from "../src/core/paths.ts";
import { probeBwrapAvailable } from "../src/core/microSandbox.ts";
import { PluginSandbox } from "../src/core/pluginSandbox.ts";
import { signPluginManifest, type PluginManifest } from "../src/core/pluginSdk.ts";

const bwrapReady = await probeBwrapAvailable();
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

async function startBridge(stateFilePath?: string | null): Promise<IdeBridgeServer> {
  const bridge = new IdeBridgeServer({
    port: 0,
    stateFilePath: stateFilePath === undefined ? null : stateFilePath,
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
    const bridge = await startBridge(stateFile);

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

    const bridge = await startBridge(null);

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
        executeWorkspaceTests({ workspace: wsDir, command: badCmd, target: "ok.test.mjs" }),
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
        executeWorkspaceTests({ workspace: wsDir, command: "cargo test", filter: badFilter }),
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
    const bridge = await startBridge(stateFile);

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

    const bridge = await startBridge(null);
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

    const bridge = await startBridge(null);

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
    const bridge = await startBridge(null);
    const trustedSender = { id: 99 };
    const untrustedSender = { id: 1 };

    registerIdeBridgeIpc({
      bridge: () => bridge,
      workspaceDir: () => wsDir,
      fromTrustedWindow: (event) => event.sender === (trustedSender as unknown),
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
});
