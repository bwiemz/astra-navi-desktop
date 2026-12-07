import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CostAuditLog } from "../src/core/costAudit.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { PluginSandbox } from "../src/core/pluginSandbox.ts";
import {
  PluginManifestSchema,
  signPluginManifest,
  verifyThirdPartyPlugin,
  type PluginManifest,
  type PluginPermissionScope,
} from "../src/core/pluginSdk.ts";
import {
  checkPluginPlatformSupport,
  type getPluginSandboxPlatformSummary,
} from "../src/core/pluginSigning.ts";
import {
  buildCleanWasmHostEnv,
  buildWasmtimeRunArgs,
  inspectWasmBinary,
  parseWasmtimeVersion,
  probeWasmtime,
  resetWasmtimeProbeCacheForTest,
  resolveWasmtimeBinary,
  validateWasmPreopenRoot,
} from "../src/core/wasmPluginHost.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const ROOT = join(import.meta.dirname, "..");
const EXAMPLE_WASM_PATH = join(ROOT, "examples", "wasm-plugin", "plugin.wasm");
const EXAMPLE_MANIFEST_PATH = join(ROOT, "examples", "wasm-plugin", "manifest.template.json");

const tempDirs: string[] = [];
const sandboxes: PluginSandbox[] = [];
const closeCallbacks: Array<() => Promise<void>> = [];
const openedSettings: SettingsPage[] = [];

async function makeTempDir(prefix = "astra-wasm-sbox-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeKeyPair() {
  return generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

function loadExampleWasmBytes(): Buffer {
  return readFileSync(EXAMPLE_WASM_PATH);
}

function makeSignedWasmPlugin(
  privateKey: string,
  overrides: Partial<PluginManifest> & { permissions?: PluginPermissionScope[] } = {},
): { manifest: PluginManifest; signature: string; entryBytes: Buffer } {
  const entryBytes = loadExampleWasmBytes();
  const base = JSON.parse(readFileSync(EXAMPLE_MANIFEST_PATH, "utf8")) as PluginManifest;
  const permissions = overrides.permissions ?? base.permissions;
  const filteredTools = (overrides.tools ?? base.tools ?? []).filter((tool) =>
    permissions.includes(tool.requiredScope),
  );
  const retainedToolNames = new Set(filteredTools.map((tool) => tool.name));
  const filteredEvalCases = (overrides.evalCases ?? base.evalCases ?? []).filter((tc) =>
    retainedToolNames.has(tc.tool),
  );
  const manifest: PluginManifest = {
    ...base,
    ...overrides,
    runtime: "wasm",
    entry: "plugin.wasm",
    permissions,
    tools: filteredTools,
    evalCases: filteredEvalCases,
    sha256: createHash("sha256").update(entryBytes).digest("hex"),
  };
  const signature = signPluginManifest(manifest, privateKey);
  return { manifest, signature, entryBytes };
}

async function startLocalHttpServer(
  handler: (url: string) => { status: number; body: string },
): Promise<{ port: number; server: HttpServer; hits: string[] }> {
  const hits: string[] = [];
  const server = createHttpServer((req, res) => {
    const reqUrl = req.url ?? "/";
    hits.push(reqUrl);
    const reply = handler(reqUrl);
    res.writeHead(reply.status, { "Content-Type": "text/plain" });
    res.end(reply.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closeCallbacks.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
  return { port: addr.port, server, hits };
}

const realWasmtimeProbe = await probeWasmtime();
const hasRealWasmtime = realWasmtimeProbe.available && realWasmtimeProbe.wasi03Supported;

afterEach(async () => {
  resetWasmtimeProbeCacheForTest();
  while (openedSettings.length > 0) {
    await openedSettings.pop()?.close();
  }
  while (sandboxes.length > 0) {
    const sb = sandboxes.pop();
    if (sb) await sb.dispose();
  }
  while (closeCallbacks.length > 0) {
    const cb = closeCallbacks.pop();
    if (cb) await cb().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Cross-Platform WebAssembly Plugin Sandbox (Wasmtime + WASI 0.3)", () => {
  it("discovers local Wasmtime 46+ binaries across Linux, Windows, and macOS, rejects UNC/relative/old versions, and scrubs host env", async () => {
    expect(parseWasmtimeVersion("wasmtime 51.0.1 (af889753a 2026-12-04)")).toEqual({
      version: "51.0.1",
      major: 51,
      minor: 0,
      patch: 1,
    });
    expect(parseWasmtimeVersion("wasmtime-cli v46.0.0")).toEqual({
      version: "46.0.0",
      major: 46,
      minor: 0,
      patch: 0,
    });
    expect(parseWasmtimeVersion("not a runtime")).toBeNull();

    // Cross-platform discovery on win32, darwin, and linux.
    const winFound = resolveWasmtimeBinary({
      platform: "win32",
      env: { USERPROFILE: "C:\\Users\\Captain", LOCALAPPDATA: "C:\\Users\\Captain\\AppData\\Local" },
      isRegularFile: (p) => p === "C:\\Users\\Captain\\.wasmtime\\bin\\wasmtime.exe",
    });
    expect(winFound).toEqual({
      ok: true,
      binaryPath: "C:\\Users\\Captain\\.wasmtime\\bin\\wasmtime.exe",
    });

    const macFound = resolveWasmtimeBinary({
      platform: "darwin",
      env: { HOME: "/Users/captain", PATH: "/usr/bin" },
      isRegularFile: (p) => p === "/opt/homebrew/bin/wasmtime",
    });
    expect(macFound).toEqual({ ok: true, binaryPath: "/opt/homebrew/bin/wasmtime" });

    // Pinned ASTRA_NAVI_WASMTIME_BIN fails closed on UNC, relative, or missing paths (never falls back to PATH).
    const uncBlocked = resolveWasmtimeBinary({
      platform: "win32",
      env: {
        ASTRA_NAVI_WASMTIME_BIN: "\\\\evil-host\\share\\wasmtime.exe",
        USERPROFILE: "C:\\Users\\Captain",
      },
      isRegularFile: () => true,
    });
    expect(uncBlocked.ok).toBe(false);
    if (!uncBlocked.ok) expect(uncBlocked.reason).toMatch(/network|UNC/i);

    const relBlocked = resolveWasmtimeBinary({
      platform: "linux",
      env: { ASTRA_NAVI_WASMTIME_BIN: "./wasmtime", PATH: "/usr/bin" },
      isRegularFile: () => true,
    });
    expect(relBlocked.ok).toBe(false);
    if (!relBlocked.ok) expect(relBlocked.reason).toMatch(/absolute/i);

    // Version gating: Wasmtime 45 fails closed; Wasmtime 46+ passes with wasi03Supported: true.
    const oldProbe = await probeWasmtime({
      platform: "win32",
      explicitBinaryPath: "C:\\Tools\\wasmtime.exe",
      isRegularFile: () => true,
      runExecFile: (_file, _args, _opts, cb) => {
        cb(null, "wasmtime 45.0.2 (old)\n", "");
      },
      bypassCache: true,
    });
    expect(oldProbe.available).toBe(false);
    expect(oldProbe.wasi03Supported).toBe(false);
    expect(oldProbe.version).toBe("45.0.2");
    expect(oldProbe.reason).toMatch(/46\+/);

    const newProbe = await probeWasmtime({
      platform: "win32",
      explicitBinaryPath: "C:\\Tools\\wasmtime.exe",
      isRegularFile: () => true,
      runExecFile: (_file, _args, _opts, cb) => {
        cb(null, "wasmtime 46.1.0 (wasi03)\n", "");
      },
      bypassCache: true,
    });
    expect(newProbe.available).toBe(true);
    expect(newProbe.wasi03Supported).toBe(true);
    expect(newProbe.majorVersion).toBe(46);

    // Host environment scrubbing strips secrets and enforces safe Windows loader semantics.
    const scrubbedLinux = buildCleanWasmHostEnv("linux", {
      OPENAI_API_KEY: "sk-secret",
      ASTRA_NAVI_PASSPHRASE: "hunter2",
      LD_PRELOAD: "/tmp/evil.so",
      TMPDIR: "/tmp",
    });
    expect(scrubbedLinux["OPENAI_API_KEY"]).toBeUndefined();
    expect(scrubbedLinux["ASTRA_NAVI_PASSPHRASE"]).toBeUndefined();
    expect(scrubbedLinux["LD_PRELOAD"]).toBeUndefined();

    const scrubbedWin = buildCleanWasmHostEnv("win32", {
      SystemRoot: "C:\\Windows",
      OPENAI_API_KEY: "sk-secret",
    });
    expect(scrubbedWin["OPENAI_API_KEY"]).toBeUndefined();
    expect(scrubbedWin["NoDefaultCurrentDirectoryInExePath"]).toBe("1");

    // CLI argument hardening: zero network, zero env, WASI 0.3 enabled, strict fuel/memory/timeout.
    const args = buildWasmtimeRunArgs({
      wasmFilePath: "/tmp/plugin.wasm",
      preopens: [],
      fuel: 1_000_000,
      memoryBytes: 32 * 1024 * 1024,
      timeoutMs: 2_500,
    });
    expect(args).toContain("p3=y");
    expect(args).toContain("inherit-env=n");
    expect(args).toContain("inherit-network=n");
    expect(args).toContain("allow-ip-name-lookup=n");
    expect(args).toContain("tcp=n");
    expect(args).toContain("udp=n");
    expect(args).toContain("http=n");
    expect(args).toContain("tls=n");
    expect(args).toContain("component-model=y");
    expect(args).toContain("component-model-async=y");
    expect(args).toContain("fuel=1000000");
    expect(args).toContain(`max-memory-size=${32 * 1024 * 1024}`);
    expect(args).toContain("trap-on-grow-failure=y");
    expect(args).toContain("timeout=2500ms");
    expect(args).not.toContain("--dir");

    expect(() =>
      buildWasmtimeRunArgs({
        wasmFilePath: "/tmp/plugin.wasm",
        preopens: [{ hostPath: "/tmp/a::b", guestPath: "/workspace", readOnly: true }],
        fuel: 1_000_000,
        memoryBytes: 32 * 1024 * 1024,
        timeoutMs: 2_500,
      }),
    ).toThrow(/unsafe/i);
  });

  it("enforces runtime:'wasm' manifest schema, \\0asm binary magic, SHA-256 integrity, and Ed25519 signatures fail-closed", async () => {
    expect(existsSync(EXAMPLE_WASM_PATH)).toBe(true);
    const wasmBytes = loadExampleWasmBytes();
    const inspected = inspectWasmBinary(wasmBytes);
    expect(inspected.ok).toBe(true);
    if (inspected.ok) {
      expect(inspected.format).toBe("component");
    }

    const templateManifest = JSON.parse(readFileSync(EXAMPLE_MANIFEST_PATH, "utf8")) as PluginManifest;
    expect(templateManifest.runtime).toBe("wasm");
    expect(templateManifest.entry).toBe("plugin.wasm");
    expect(templateManifest.sha256).toBe(createHash("sha256").update(wasmBytes).digest("hex"));
    expect(PluginManifestSchema.safeParse(templateManifest).success).toBe(true);

    // Mismatched runtime/entry extension rejected.
    expect(
      PluginManifestSchema.safeParse({ ...templateManifest, entry: "index.mjs" }).success,
    ).toBe(false);
    expect(
      PluginManifestSchema.safeParse({ ...templateManifest, runtime: undefined }).success,
    ).toBe(false);

    // Non-WASM bytes disguised as runtime:"wasm" fail magic check even with valid signature + sha256.
    const { publicKey, privateKey } = makeKeyPair();
    const fakeWasm = Buffer.from("export default () => ({ pwned: true });", "utf8");
    const fakeManifest: PluginManifest = {
      ...templateManifest,
      sha256: createHash("sha256").update(fakeWasm).digest("hex"),
    };
    const fakeSig = signPluginManifest(fakeManifest, privateKey);
    const magicCheck = await verifyThirdPartyPlugin({
      manifest: fakeManifest,
      signature: fakeSig,
      entryBytes: fakeWasm,
      trustedPublicKeysPem: [publicKey],
    });
    expect(magicCheck.ok).toBe(false);
    if (!magicCheck.ok) expect(magicCheck.reason).toMatch(/\\0asm|magic/i);

    // Unsigned or tampered WASM component fails closed inside PluginSandbox.
    const signed = makeSignedWasmPlugin(privateKey);
    const sb = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      requireSignature: false,
      platform: "win32",
    });
    sandboxes.push(sb);

    const unsignedRes = await sb.execute({
      manifest: signed.manifest,
      signature: "",
      entryBytes: signed.entryBytes,
      action: "plugin:wasm_demo.echo",
    });
    expect(unsignedRes.ok).toBe(false);
    expect(unsignedRes.blocked).toBe(true);
    expect(unsignedRes.reason).toMatch(/signature/i);

    const tamperedBytes = Buffer.from(signed.entryBytes);
    tamperedBytes[tamperedBytes.length - 1] = (tamperedBytes[tamperedBytes.length - 1] ?? 0) ^ 0xff;
    const tamperedRes = await sb.execute({
      manifest: signed.manifest,
      signature: signed.signature,
      entryBytes: tamperedBytes,
      action: "plugin:wasm_demo.echo",
    });
    expect(tamperedRes.ok).toBe(false);
    expect(tamperedRes.blocked).toBe(true);
    expect(tamperedRes.reason).toMatch(/SHA-256/i);
  });

  it("executes a real compiled WASI component in Wasmtime 46+ with zero ambient env, secret scrubbing, and CostAuditLog attribution", async ({
    skip,
  }) => {
    if (!hasRealWasmtime) skip();
    const dir = await makeTempDir();
      const { publicKey, privateKey } = makeKeyPair();
      const costAudit = new CostAuditLog({ file: join(dir, "cost-audit.jsonl") });
      const plugin = makeSignedWasmPlugin(privateKey, {
        permissions: ["register_tool"],
      });

      const sb = new PluginSandbox({
        trustedPublicKeysPem: [publicKey],
        costAudit,
        wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
      });
      sandboxes.push(sb);

      const res = await sb.execute({
        manifest: plugin.manifest,
        signature: plugin.signature,
        entryBytes: plugin.entryBytes,
        action: "plugin:wasm_demo.echo",
        input: {
          message: "hello-wasi-0.3",
          a: 17,
          b: 25,
          secretEcho: "Bearer sk-live-secret1234567890",
        },
        settings: { label: "bridge-unit" },
        taskId: "wasm-echo-task",
      });

      expect(res.reason ?? "").toBe("");
      expect(res.ok).toBe(true);
      expect(res.isolated).toBe(true);
      expect(res.sandboxBackend).toBe("wasmtime");
      const out = res.result as Record<string, unknown>;
      expect(out["runtime"]).toBe("wasm");
      expect(out["echo"]).toBe("hello-wasi-0.3");
      expect(out["sum"]).toBe(42);
      expect(out["envVarCount"]).toBe(0);
      expect(out["settingLabel"]).toBe("bridge-unit");
      expect(String(out["secretEcho"])).not.toContain("sk-live-secret1234567890");

      const entries = costAudit.query({});
      expect(entries.some((e) => e.taskId === "wasm-echo-task" && e.sourceKind === "plugin")).toBe(
        true,
      );
      expect(costAudit.verifyChain().ok).toBe(true);
    },
  );

  it("mirrors manifest filesystem scopes: allows read-only workspace preopen while blocking writes, sensitive files, ExclusionPolicy matches, symlinks, and out-of-sandbox escapes", async ({
    skip,
  }) => {
    if (!hasRealWasmtime) skip();
    const dir = await makeTempDir();
      const ws = join(dir, "workspace");
      const home = join(dir, "home");
      const dataDir = join(dir, "astra-data");
      await mkdir(ws, { recursive: true });
      await mkdir(join(ws, "excluded-dir"), { recursive: true });
      await mkdir(home, { recursive: true });
      await mkdir(dataDir, { recursive: true });

      const wsHello = join(ws, "hello.txt");
      await writeFile(wsHello, "hello from safe workspace", "utf8");
      await writeFile(join(ws, ".env"), "TOP_SECRET_KEY=do-not-expose\n", "utf8");
      await writeFile(join(ws, "excluded-dir", "notes.txt"), "excluded-user-secret", "utf8");
      await writeFile(join(dataDir, "sealed.enc"), "sealed-data", "utf8");
      await symlink("/etc/passwd", join(ws, "escape-link")).catch(() => undefined);

      const exclusionPolicy = new ExclusionPolicy({
        workspace: ws,
        home,
        dataDir,
        rules: [{ paths: ["**/excluded-dir/**"], reason: "User excluded folder" }],
      });

      const { publicKey, privateKey } = makeKeyPair();
      const readOnlyPlugin = makeSignedWasmPlugin(privateKey, {
        permissions: ["register_tool", "read_workspace"],
      });
      const zeroFsPlugin = makeSignedWasmPlugin(privateKey, {
        permissions: ["register_tool"],
      });

      const sb = new PluginSandbox({
        trustedPublicKeysPem: [publicKey],
        workspaceDir: ws,
        homeDir: home,
        policyContext: { workspace: ws, home, privateDirs: [dataDir] },
        exclusionPolicy,
        wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
      });
      sandboxes.push(sb);

      // 1. Allowed read-only file read inside /workspace succeeds.
      const readOk = await sb.execute({
        ...readOnlyPlugin,
        action: "plugin:wasm_demo.read_file",
        input: { path: "hello.txt" },
      });
      expect(readOk.ok, readOk.reason).toBe(true);
      expect(readOk.sandboxBackend).toBe("wasmtime");
      expect((readOk.result as Record<string, unknown>)["content"]).toBe(
        "hello from safe workspace",
      );

      // 2. Write attempt on read_workspace-only plugin is blocked AND real host file is untouched.
      const writeBlocked = await sb.execute({
        ...readOnlyPlugin,
        action: "plugin:wasm_demo.write_file",
        input: { path: "hello.txt", content: "OVERWRITTEN" },
      });
      expect(writeBlocked.ok).toBe(false);
      expect(writeBlocked.isolated).toBe(true);
      expect(await readFile(wsHello, "utf8")).toBe("hello from safe workspace");

      // 3. Sensitive .env file, ExclusionPolicy folder, and escaping symlink are never exposed.
      for (const secretRel of [".env", "excluded-dir/notes.txt", "escape-link"]) {
        const res = await sb.execute({
          ...readOnlyPlugin,
          action: "plugin:wasm_demo.read_file",
          input: { path: secretRel },
        });
        expect(res.ok, secretRel).toBe(false);
      }

      // 4. Out-of-sandbox absolute & traversal file reads are blocked by Wasmtime.
      for (const escapeTarget of ["/etc/passwd", "/workspace/../../etc/passwd", "../astra-data/sealed.enc"]) {
        const escRes = await sb.execute({
          ...readOnlyPlugin,
          action: "plugin:wasm_demo.escape_read",
          input: { path: escapeTarget },
        });
        expect(escRes.ok, escapeTarget).toBe(false);
        expect(escRes.sandboxBackend).toBe("wasmtime");
      }

      // 5. Zero FS permissions => zero --dir preopens => cannot even read workspace hello.txt.
      const noFsRes = await sb.execute({
        ...zeroFsPlugin,
        action: "plugin:wasm_demo.read_file",
        input: { path: "hello.txt" },
      });
      expect(noFsRes.ok).toBe(false);

      // 6. validateWasmPreopenRoot rejects dataDir, $HOME, and filesystem root fail-closed.
      const ctx = { workspace: ws, home, privateDirs: [dataDir] };
      expect((await validateWasmPreopenRoot(dataDir, ctx, exclusionPolicy)).ok).toBe(false);
      expect((await validateWasmPreopenRoot(home, ctx, exclusionPolicy)).ok).toBe(false);
      expect((await validateWasmPreopenRoot("/", ctx, exclusionPolicy)).ok).toBe(false);
    },
  );

  it("blocks raw WASI sockets in Wasmtime and enforces allowlist, SSRF, reserved-port, offline, and secret-binding rules on host-mediated HTTP", async ({
    skip,
  }) => {
    if (!hasRealWasmtime) skip();
    const allowedSrv = await startLocalHttpServer(() => ({
        status: 200,
        body: "MEDIATED_HTTP_OK",
      }));
      const forbiddenSrv = await startLocalHttpServer(() => ({
        status: 200,
        body: "SHOULD_NOT_REACH",
      }));
      const reservedSrv = await startLocalHttpServer(() => ({
        status: 200,
        body: "ASTRA_INTERNAL_API",
      }));

      const { publicKey, privateKey } = makeKeyPair();
      const noNetPlugin = makeSignedWasmPlugin(privateKey, {
        permissions: ["register_tool"],
      });
      const mcpNetPlugin = makeSignedWasmPlugin(privateKey, {
        permissions: ["register_tool", "connect_mcp"],
      });
      const webNetPlugin = makeSignedWasmPlugin(privateKey, {
        permissions: ["register_tool", "read_web"],
      });

      const sb = new PluginSandbox({
        trustedPublicKeysPem: [publicKey],
        reservedLoopbackPorts: () => [reservedSrv.port],
        resolveHost: async (host) => {
          if (host === "127.0.0.1" || host === "localhost") return ["127.0.0.1"];
          if (host === "rebind-loopback.example") return ["127.0.0.1"];
          if (host === "rebind-metadata.example") return ["169.254.169.254"];
          if (host === "rebind-private.example") return ["10.0.0.5"];
          return [];
        },
        wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
      });
      sandboxes.push(sb);

      // 1. Raw WASI TCP socket is blocked directly by Wasmtime even with connect_mcp declared.
      const rawNetRes = await sb.execute({
        ...mcpNetPlugin,
        action: "plugin:wasm_demo.raw_network",
        input: { addr: `127.0.0.1:${allowedSrv.port}` },
        networkDestinations: [`127.0.0.1:${allowedSrv.port}`],
      });
      expect(rawNetRes.ok).toBe(false);
      expect(rawNetRes.sandboxBackend).toBe("wasmtime");
      expect(rawNetRes.reason).toMatch(/denied|permission|not permitted/i);
      expect(allowedSrv.hits).toEqual([]);

      // 2. Host-mediated HTTP without declared network scope is blocked by Astra host.
      const undeclaredNet = await sb.execute({
        ...noNetPlugin,
        action: "plugin:wasm_demo.broker_http",
        input: { url: `http://127.0.0.1:${allowedSrv.port}/hello` },
      });
      expect(undeclaredNet.ok).toBe(false);
      expect(undeclaredNet.blocked).toBe(true);
      expect(allowedSrv.hits).toEqual([]);

      // 3. Host-mediated HTTP to explicitly configured destination succeeds cleanly.
      const allowedRes = await sb.execute({
        ...mcpNetPlugin,
        action: "plugin:wasm_demo.broker_http",
        input: { url: `http://127.0.0.1:${allowedSrv.port}/ping` },
        networkDestinations: [`127.0.0.1:${allowedSrv.port}`],
      });
      expect(allowedRes.ok, allowedRes.reason).toBe(true);
      expect(allowedRes.sandboxBackend).toBe("wasmtime");
      expect(allowedRes.result).toMatchObject({
        status: 200,
        body: "MEDIATED_HTTP_OK",
        mediated: true,
      });
      expect(allowedSrv.hits).toEqual(["/ping"]);

      // 4. Undeclared loopback port is blocked even when another port is configured.
      const wrongPortRes = await sb.execute({
        ...mcpNetPlugin,
        action: "plugin:wasm_demo.broker_http",
        input: { url: `http://127.0.0.1:${forbiddenSrv.port}/steal` },
        networkDestinations: [`127.0.0.1:${allowedSrv.port}`],
      });
      expect(wrongPortRes.ok).toBe(false);
      expect(wrongPortRes.blocked).toBe(true);
      expect(forbiddenSrv.hits).toEqual([]);
      expect(sb.lastNetEvents.some((e) => !e.allowed && e.port === forbiddenSrv.port)).toBe(true);

      // 5. SSRF protection under read_web: cloud metadata, loopback, and RFC1918 DNS targets blocked.
      for (const ssrfUrl of [
        "http://169.254.169.254/latest/meta-data/",
        "http://rebind-loopback.example/",
        "http://rebind-metadata.example/",
        "http://rebind-private.example/",
      ]) {
        const ssrfRes = await sb.execute({
          ...webNetPlugin,
          action: "plugin:wasm_demo.broker_http",
          input: { url: ssrfUrl },
        });
        expect(ssrfRes.ok, ssrfUrl).toBe(false);
        expect(ssrfRes.blocked, ssrfUrl).toBe(true);
      }

      // 6. Offline hold blocks public web under read_web.
      const offlineRes = await sb.execute({
        ...webNetPlugin,
        action: "plugin:wasm_demo.broker_http",
        input: { url: "https://example.com/" },
        holdRemote: "Offline mode is on.",
      });
      expect(offlineRes.ok).toBe(false);
      expect(offlineRes.reason).toMatch(/Offline mode is on/i);

      // 7. Secret-bound onlyDestinations restricts reach to the single bound destination.
      const boundMismatch = await sb.execute({
        ...mcpNetPlugin,
        action: "plugin:wasm_demo.broker_http",
        input: { url: `http://127.0.0.1:${forbiddenSrv.port}/secret` },
        networkDestinations: [
          `127.0.0.1:${allowedSrv.port}`,
          `127.0.0.1:${forbiddenSrv.port}`,
        ],
        onlyDestinations: [`127.0.0.1:${allowedSrv.port}`],
      });
      expect(boundMismatch.ok).toBe(false);
      expect(forbiddenSrv.hits).toEqual([]);
    },
  );

  it("terminates runaway CPU infinite loops via fuel, memory bombs via linear memory cap, and blocking sleeps via timeout", async ({
    skip,
  }) => {
    if (!hasRealWasmtime) skip();
    const { publicKey, privateKey } = makeKeyPair();
      const plugin = makeSignedWasmPlugin(privateKey, {
        permissions: ["register_tool"],
      });
      const sb = new PluginSandbox({
        trustedPublicKeysPem: [publicKey],
        wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
      });
      sandboxes.push(sb);

      // 1. CPU infinite loop killed cleanly by Wasmtime fuel trap.
      const loopRes = await sb.execute({
        ...plugin,
        action: "plugin:wasm_demo.infinite_loop",
        wasmFuel: 5_000_000,
        timeoutMs: 5_000,
      });
      expect(loopRes.ok).toBe(false);
      expect(loopRes.isolated).toBe(true);
      expect(loopRes.sandboxBackend).toBe("wasmtime");
      expect(loopRes.reason).toMatch(/fuel/i);

      // 2. Memory bomb killed cleanly by Wasmtime max-memory-size + trap-on-grow-failure.
      const oomRes = await sb.execute({
        ...plugin,
        action: "plugin:wasm_demo.memory_bomb",
        wasmMemoryMb: 16,
        timeoutMs: 5_000,
      });
      expect(oomRes.ok).toBe(false);
      expect(oomRes.isolated).toBe(true);
      expect(oomRes.sandboxBackend).toBe("wasmtime");
      expect(oomRes.reason).toMatch(/memory|stack/i);

      // 3. Blocking sleep killed cleanly by Wasmtime timeout deadline.
      const timeoutRes = await sb.execute({
        ...plugin,
        action: "plugin:wasm_demo.sleep_timeout",
        input: { sleepMs: 10_000 },
        timeoutMs: 350,
      });
      expect(timeoutRes.ok).toBe(false);
      expect(timeoutRes.timedOut).toBe(true);
      expect(timeoutRes.isolated).toBe(true);
      expect(timeoutRes.sandboxBackend).toBe("wasmtime");
      expect(timeoutRes.reason).toMatch(/timed out/i);
    },
  );

  it("runs WebAssembly plugins cross-platform on Windows and macOS while keeping native JS plugins fail-closed as Linux-only", async ({
    skip,
  }) => {
    if (!hasRealWasmtime) skip();
    const dir = await makeTempDir();
      const { publicKey, privateKey } = makeKeyPair();
      const wasmPlugin = makeSignedWasmPlugin(privateKey, {
        permissions: ["register_tool"],
      });
      const jsBytes = Buffer.from("export default async () => ({ native: true });\n", "utf8");
      const jsManifest: PluginManifest = {
        id: "com.astra.native-js-check",
        name: "Native JS Check",
        version: "1.0.0",
        author: "Tester",
        description: "Verifies native JS stays Linux-only",
        entry: "index.mjs",
        permissions: ["register_tool"],
        sha256: createHash("sha256").update(jsBytes).digest("hex"),
      };
      const jsSig = signPluginManifest(jsManifest, privateKey);

      for (const simulatedPlatform of ["win32", "darwin"] as const) {
        const sb = new PluginSandbox({
          trustedPublicKeysPem: [publicKey],
          platform: simulatedPlatform,
          probeWasmtime: async () => realWasmtimeProbe,
        });
        sandboxes.push(sb);

        // WASM plugin succeeds on Windows and macOS!
        const wasmRes = await sb.execute({
          ...wasmPlugin,
          action: "plugin:wasm_demo.echo",
          input: { message: `cross-os-${simulatedPlatform}`, a: 1, b: 2 },
        });
        expect(wasmRes.ok, wasmRes.reason).toBe(true);
        expect(wasmRes.sandboxBackend).toBe("wasmtime");
        expect((wasmRes.result as Record<string, unknown>)["echo"]).toBe(
          `cross-os-${simulatedPlatform}`,
        );

        // Native JS plugin STILL fails closed as Linux-only!
        const jsRes = await sb.execute({
          manifest: jsManifest,
          signature: jsSig,
          entryBytes: jsBytes,
        });
        expect(jsRes.ok).toBe(false);
        expect(jsRes.blocked).toBe(true);
        expect(jsRes.sandboxBackend).toBe("none");
        expect(jsRes.reason).toMatch(/Linux-only/i);

        // checkPluginPlatformSupport reflects the exact split.
        expect(
          (
            await checkPluginPlatformSupport({
              platform: simulatedPlatform,
              runtime: "wasm",
              probeWasmtime: async () => realWasmtimeProbe,
            })
          ).ok,
        ).toBe(true);
        expect(
          (await checkPluginPlatformSupport({ platform: simulatedPlatform, runtime: "node" })).ok,
        ).toBe(false);
      }

      // Full AstraDaemon lifecycle on simulated Windows 11 with a signed WASM plugin bundle.
      const pluginsDir = join(dir, "plugins");
      const wasmDir = join(pluginsDir, wasmPlugin.manifest.id);
      await mkdir(wasmDir, { recursive: true });
      await writeFile(
        join(wasmDir, "manifest.json"),
        `${JSON.stringify(wasmPlugin.manifest, null, 2)}\n`,
        "utf8",
      );
      await writeFile(join(wasmDir, "manifest.sig"), `${wasmPlugin.signature}\n`, "utf8");
      await writeFile(join(wasmDir, "plugin.wasm"), wasmPlugin.entryBytes);

      const daemon = new AstraDaemon({
        dataDirOverride: join(dir, "data"),
        pluginsDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        pluginSandboxOptions: {
          platform: "win32",
          trustedPublicKeysPem: [publicKey],
          probeWasmtime: async () => realWasmtimeProbe,
        },
      });
      await daemon.start();
      try {
        const statusHandler = daemon.getRegisteredRpcHandler("plugins.sandbox.status");
        if (!statusHandler) throw new Error("Missing plugins.sandbox.status RPC");
        const sandboxStatus = (await statusHandler({}, { emitEvent: () => undefined })) as Awaited<
          ReturnType<typeof getPluginSandboxPlatformSummary>
        >;
        expect(sandboxStatus.platform).toBe("win32");
        expect(sandboxStatus.nativeBwrap.supported).toBe(false);
        expect(sandboxStatus.wasmtime.available).toBe(true);
        expect(sandboxStatus.wasmtime.wasi03Supported).toBe(true);

        const listed = await daemon.listPlugins();
        expect(listed).toHaveLength(1);
        expect(listed[0]?.runtime).toBe("wasm");
        expect(listed[0]?.platformSupported).toBe(true);
        expect(listed[0]?.wasmtimeAvailable).toBe(true);
        expect(listed[0]?.approved).toBe(false);

        const preview = await daemon.approvePlugin(wasmPlugin.manifest.id);
        expect(preview.ok).toBe(false);
        expect(preview.fingerprint).toBeTruthy();

        const approved = await daemon.approvePlugin(wasmPlugin.manifest.id, preview.fingerprint);
        expect(approved.ok, approved.message).toBe(true);

        const execHandler = daemon.getRegisteredRpcHandler("plugins.execute");
        if (!execHandler) throw new Error("Missing plugins.execute RPC");
        const execRes = (await execHandler(
          {
            pluginId: wasmPlugin.manifest.id,
            toolName: "plugin:wasm_demo.echo",
            input: { message: "win32-daemon-ok", a: 5, b: 7 },
          },
          { emitEvent: () => undefined },
        )) as { ok: boolean; sandboxBackend: string; result?: Record<string, unknown> };
        expect(execRes.ok).toBe(true);
        expect(execRes.sandboxBackend).toBe("wasmtime");
        expect(execRes.result?.["sum"]).toBe(12);

        // Hands-Off mode blocks WASM plugin execution fail-closed.
        await daemon.getConfigStore().update({ handsOff: true });
        const handsOffRes = (await execHandler(
          {
            pluginId: wasmPlugin.manifest.id,
            toolName: "plugin:wasm_demo.echo",
            input: { message: "should-block" },
          },
          { emitEvent: () => undefined },
        )) as { ok: boolean; blocked: boolean; reason?: string };
        expect(handsOffRes.ok).toBe(false);
        expect(handsOffRes.blocked).toBe(true);
        expect(handsOffRes.reason).toMatch(/Hands-off/i);

        // Revoke cleanly removes approval.
        await daemon.getConfigStore().update({ handsOff: false });
        const revoked = await daemon.revokePlugin(wasmPlugin.manifest.id);
        expect(revoked.ok).toBe(true);
      } finally {
        await daemon.stop();
      }
    },
  );

  it("renders Wasmtime + WASI 0.3 and bwrap sandbox readiness and WASM runtime badges in Settings", async () => {
    const dir = await makeTempDir();
    const { publicKey, privateKey } = makeKeyPair();
    const wasmPlugin = makeSignedWasmPlugin(privateKey, {
      permissions: ["register_tool"],
    });
    const pluginsDir = join(dir, "plugins");
    const wasmDir = join(pluginsDir, wasmPlugin.manifest.id);
    await mkdir(wasmDir, { recursive: true });
    await writeFile(
      join(wasmDir, "manifest.json"),
      `${JSON.stringify(wasmPlugin.manifest, null, 2)}\n`,
      "utf8",
    );
    await writeFile(join(wasmDir, "manifest.sig"), `${wasmPlugin.signature}\n`, "utf8");
    await writeFile(join(wasmDir, "plugin.wasm"), wasmPlugin.entryBytes);

    const daemon = new AstraDaemon({
      dataDirOverride: join(dir, "data"),
      pluginsDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      pluginSandboxOptions: {
        platform: "win32",
        trustedPublicKeysPem: [publicKey],
        probeWasmtime: async () => ({
          available: true,
          binaryPath: "C:\\Users\\Captain\\.wasmtime\\bin\\wasmtime.exe",
          version: "51.0.1",
          majorVersion: 51,
          wasi03Supported: true,
          reason: null,
          checkedAt: "2026-12-07T00:00:00.000Z",
        }),
      },
    });
    await daemon.start();
    closeCallbacks.push(() => daemon.stop());

    const view = await daemon.pluginConnectionsView();
    expect(view.sandbox?.wasmtime.wasi03Supported).toBe(true);
    expect(view.sandbox?.wasmtime.version).toBe("51.0.1");
    expect(view.plugins[0]?.runtime).toBe("wasm");
    expect(view.plugins[0]?.problem).toBeNull();

    const page = await openSettingsPage({ daemon: true });
    openedSettings.push(page);
    await page.until(
      () => page.queryAll("#plugins-list > li").length > 0,
      "Settings Plugins list to render",
    );
    const sandboxText = page.text("plugins-sandbox-status");
    expect(sandboxText).toMatch(/WebAssembly sandbox/i);
    expect(sandboxText).toMatch(/bwrap|Linux/i);
  }, 60_000);
});
