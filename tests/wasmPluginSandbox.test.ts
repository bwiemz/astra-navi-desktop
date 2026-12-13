import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
} from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CommunityPublisherKeyStore,
  enforceDevUnsignedCapabilityLock,
} from "../src/core/communityPublisherKeys.ts";
import { CostAuditLog } from "../src/core/costAudit.ts";
import { LocalEmbedder, type Embedder } from "../src/core/embedder.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { PluginSandbox } from "../src/core/pluginSandbox.ts";
import {
  canonicalJsonBytes,
  PluginManifestSchema,
  signPluginManifest,
  verifyThirdPartyPlugin,
  type PluginManifest,
  type PluginPermissionScope,
} from "../src/core/pluginSdk.ts";
import {
  checkPluginPlatformSupport,
  type getPluginSandboxPlatformSummary,
  type PluginTrustVerifier,
} from "../src/core/pluginSigning.ts";
import { MIB, ResourceGovernor } from "../src/core/resourceGovernor.ts";
import {
  buildCleanWasmHostEnv,
  buildWasmtimeRunArgs,
  computeClampedWasmMemoryBytes,
  executeMediatedWasmEmbed,
  executeMediatedWasmHttp,
  inspectWasmBinary,
  parseWasmtimeVersion,
  probeWasmtime,
  resetWasmtimeProbeCacheForTest,
  resolveWasmtimeBinary,
  validateWasmPreopenRoot,
  WasmPluginHost,
} from "../src/core/wasmPluginHost.ts";
import {
  isWasmPluginKvFileName,
  redactWasmKvTelemetry,
  WASM_PLUGIN_KV_DIR,
  WasmPluginKvStore,
  wasmPluginKvFileName,
} from "../src/core/wasmPluginKv.ts";
import { MAX_VFS_READ_BYTES, WasmPluginVfs } from "../src/core/wasmPluginVfs.ts";
import { WasmPluginWsManager } from "../src/core/wasmPluginWs.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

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

function encodeServerWsFrame(payload: Buffer, opcode = 0x1): Buffer {
  const len = payload.byteLength;
  const head =
    len < 126
      ? Buffer.from([0x80 | opcode, len])
      : Buffer.from([0x80 | opcode, 126, (len >> 8) & 0xff, len & 0xff]);
  return Buffer.concat([head, payload]);
}

function decodeClientWsFrames(buf: Buffer): {
  frames: Array<{ opcode: number; masked: boolean; data: Buffer }>;
  rest: Buffer;
} {
  const frames: Array<{ opcode: number; masked: boolean; data: Buffer }> = [];
  let off = 0;
  while (buf.byteLength - off >= 2) {
    const b0 = buf[off] ?? 0;
    const b1 = buf[off + 1] ?? 0;
    let len = b1 & 0x7f;
    let p = off + 2;
    if (len === 126) {
      if (buf.byteLength < p + 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.byteLength < p + 8) break;
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    const masked = (b1 & 0x80) !== 0;
    const mask = masked ? buf.subarray(p, p + 4) : null;
    if (masked) p += 4;
    if (buf.byteLength < p + len) break;
    const data = Buffer.from(buf.subarray(p, p + len));
    if (mask) {
      for (let i = 0; i < data.byteLength; i += 1) {
        data[i] = (data[i] ?? 0) ^ (mask[i % 4] ?? 0);
      }
    }
    frames.push({ opcode: b0 & 0x0f, masked, data });
    off = p + len;
  }
  return { frames, rest: buf.subarray(off) };
}

async function startLocalWsServer(
  onMessage: (text: string) => string,
  options: { protocol?: string } = {},
): Promise<{
  port: number;
  received: string[];
  allClientFramesMasked: () => boolean;
}> {
  const received: string[] = [];
  let allMasked = true;
  const server = createHttpServer((_req, res) => {
    res.writeHead(426).end("Upgrade Required");
  });
  server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    const respHeaders = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      ...(options.protocol ? [`Sec-WebSocket-Protocol: ${options.protocol}`] : []),
      "\r\n",
    ].join("\r\n");
    socket.write(respHeaders);

    let pending: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const { frames, rest } = decodeClientWsFrames(Buffer.concat([pending, chunk]));
      pending = rest;
      for (const f of frames) {
        if (!f.masked) allMasked = false;
        if (f.opcode === 0x8) {
          socket.end(encodeServerWsFrame(Buffer.from([0x03, 0xe8]), 0x8));
          return;
        }
        if (f.opcode === 0x1) {
          const text = f.data.toString("utf8");
          received.push(text);
          const reply = onMessage(text);
          // Send a ping first to exercise ping->pong handling, then the text reply.
          socket.write(encodeServerWsFrame(Buffer.from("hb"), 0x9));
          socket.write(encodeServerWsFrame(Buffer.from(reply, "utf8"), 0x1));
        }
      }
    });
    socket.on("error", () => undefined);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closeCallbacks.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected numeric WS port");
  return { port: addr.port, received, allClientFramesMasked: () => allMasked };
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

    // Version gating: Wasmtime < 24 fails closed; Wasmtime 24..45 is available for WASI 0.2 only
    // (wasi03Supported: false); Wasmtime 46+ passes with wasi02Supported & wasi03Supported: true.
    const ancientProbe = await probeWasmtime({
      platform: "win32",
      explicitBinaryPath: "C:\\Tools\\wasmtime.exe",
      isRegularFile: () => true,
      runExecFile: (_file, _args, _opts, cb) => {
        cb(null, "wasmtime 23.0.1 (ancient)\n", "");
      },
      bypassCache: true,
    });
    expect(ancientProbe.available).toBe(false);
    expect(ancientProbe.wasi02Supported).toBe(false);
    expect(ancientProbe.wasi03Supported).toBe(false);

    const oldProbe = await probeWasmtime({
      platform: "win32",
      explicitBinaryPath: "C:\\Tools\\wasmtime.exe",
      isRegularFile: () => true,
      runExecFile: (_file, _args, _opts, cb) => {
        cb(null, "wasmtime 45.0.2 (old)\n", "");
      },
      bypassCache: true,
    });
    expect(oldProbe.available).toBe(true);
    expect(oldProbe.wasi02Supported).toBe(true);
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
    expect(args).toContain("cache=n");
    expect(args).toContain("p3=y");
    expect(args).toContain("inherit-env=n");
    expect(args).toContain("inherit-network=n");
    expect(args).toContain("allow-ip-name-lookup=n");
    expect(args).toContain("tcp=n");
    expect(args).toContain("udp=n");
    expect(args).toContain("http=n");
    expect(args).toContain("tls=n");
    expect(args).toContain("nn=n");
    expect(args).toContain("config=n");
    expect(args).toContain("keyvalue=n");
    expect(args).toContain("component-model=y");
    expect(args).toContain("component-model-async=y");
    expect(args).toContain("fuel=1000000");
    expect(args).toContain(`max-memory-size=${32 * 1024 * 1024}`);
    expect(args).toContain("trap-on-grow-failure=y");
    expect(args).toContain("timeout=2500ms");
    expect(args).not.toContain("--dir");

    // WASI 0.2 target disables p3 & component-model-async while keeping 100% of CLM-82 flags.
    const argsP2 = buildWasmtimeRunArgs({
      wasmFilePath: "/tmp/plugin.wasm",
      preopens: [],
      fuel: 1_000_000,
      memoryBytes: 16 * 1024 * 1024,
      timeoutMs: 2_500,
      wasiTarget: "wasi-0.2",
    });
    expect(argsP2).toContain("p3=n");
    expect(argsP2).toContain("component-model=y");
    expect(argsP2).toContain("component-model-async=n");
    expect(argsP2).toContain("inherit-env=n");
    expect(argsP2).toContain("inherit-network=n");
    expect(argsP2).toContain("tcp=n");
    expect(argsP2).toContain("udp=n");
    expect(argsP2).toContain("http=n");
    expect(argsP2).toContain("tls=n");
    expect(argsP2).toContain("keyvalue=n");
    expect(argsP2).not.toContain("--dir");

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
    await mkdir(join(ws, "sub"), { recursive: true });
    await mkdir(join(ws, "excluded-dir"), { recursive: true });
    await mkdir(join(ws, ".git", "hooks"), { recursive: true });
    await mkdir(home, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    const wsHello = join(ws, "hello.txt");
    await writeFile(wsHello, "hello from safe workspace", "utf8");
    await writeFile(join(ws, "sub", "nested.txt"), "nested safe content", "utf8");
    await writeFile(join(ws, "large.bin"), "A".repeat(MAX_VFS_READ_BYTES + 1024), "utf8");
    await writeFile(join(ws, ".env"), "TOP_SECRET_KEY=do-not-expose\n", "utf8");
    await writeFile(join(ws, ".env.local"), "LOCAL_SECRET=nope\n", "utf8");
    await writeFile(join(ws, "server.key"), "PRIVATE KEY MATERIAL\n", "utf8");
    await writeFile(join(ws, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    await writeFile(join(ws, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho pwn\n", "utf8");
    await writeFile(join(ws, ".gitmodules"), "[submodule \"x\"]\n", "utf8");
    await writeFile(join(ws, "excluded-dir", "notes.txt"), "excluded-user-secret", "utf8");
    await writeFile(join(dataDir, "sealed.enc"), "sealed-data", "utf8");
    await symlink("/etc/passwd", join(ws, "escape-link")).catch(() => undefined);
    await symlink(wsHello, join(ws, "intra-link")).catch(() => undefined);
    await symlink(join(ws, "sub"), join(ws, "link-dir")).catch(() => undefined);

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

    // 1. Host-mediated RO VFS read/list/stat succeed on safe files & folders.
    const vfsReadOk = await sb.execute({
      ...readOnlyPlugin,
      action: "plugin:wasm_demo.vfs_read",
      input: { path: "hello.txt" },
    });
    expect(vfsReadOk.ok, vfsReadOk.reason).toBe(true);
    expect(vfsReadOk.sandboxBackend).toBe("wasmtime");
    expect(vfsReadOk.result).toMatchObject({
      path: "/workspace/hello.txt",
      content: "hello from safe workspace",
      readOnly: true,
      mediated: true,
    });

    const vfsNestedOk = await sb.execute({
      ...readOnlyPlugin,
      action: "plugin:wasm_demo.vfs_read",
      input: { path: "/workspace/sub/nested.txt" },
    });
    expect(vfsNestedOk.ok, vfsNestedOk.reason).toBe(true);
    expect((vfsNestedOk.result as Record<string, unknown>)["content"]).toBe("nested safe content");

    const vfsStatOk = await sb.execute({
      ...readOnlyPlugin,
      action: "plugin:wasm_demo.vfs_stat",
      input: { path: "hello.txt" },
    });
    expect(vfsStatOk.ok, vfsStatOk.reason).toBe(true);
    expect(vfsStatOk.result).toMatchObject({
      exists: true,
      entryKind: "file",
      readOnly: true,
      mediated: true,
    });

    const vfsListOk = await sb.execute({
      ...readOnlyPlugin,
      action: "plugin:wasm_demo.vfs_list",
      input: { path: "" },
    });
    expect(vfsListOk.ok, vfsListOk.reason).toBe(true);
    const listedNames = (
      (vfsListOk.result as { entries: Array<{ name: string }> }).entries ?? []
    ).map((e) => e.name);
    expect(listedNames).toContain("hello.txt");
    expect(listedNames).toContain("sub");
    // Sensitive, excluded, git control, and symlink entries are NEVER listed.
    for (const hidden of [
      ".env",
      ".env.local",
      "server.key",
      ".git",
      ".gitmodules",
      "excluded-dir",
      "escape-link",
      "intra-link",
      "link-dir",
    ]) {
      expect(listedNames, hidden).not.toContain(hidden);
    }

    // 2. Direct WASI fs::read_to_string & fs::write are BOTH blocked (ZERO --dir preopens!).
    const directReadBlocked = await sb.execute({
      ...readOnlyPlugin,
      action: "plugin:wasm_demo.read_file",
      input: { path: "hello.txt" },
    });
    expect(directReadBlocked.ok).toBe(false);
    expect(directReadBlocked.isolated).toBe(true);

    const writeBlocked = await sb.execute({
      ...readOnlyPlugin,
      action: "plugin:wasm_demo.write_file",
      input: { path: "hello.txt", content: "OVERWRITTEN" },
    });
    expect(writeBlocked.ok).toBe(false);
    expect(writeBlocked.isolated).toBe(true);
    expect(await readFile(wsHello, "utf8")).toBe("hello from safe workspace");

    // 3. Per-read byte cap (256 KiB): whole-file read blocked; bounded slice succeeds cleanly.
    const tooLarge = await sb.execute({
      ...readOnlyPlugin,
      action: "plugin:wasm_demo.vfs_read",
      input: { path: "large.bin" },
    });
    expect(tooLarge.ok).toBe(false);
    expect(tooLarge.blocked).toBe(true);
    expect(tooLarge.reason).toMatch(/262144|cap|limit/i);

    const boundedSlice = await sb.execute({
      ...readOnlyPlugin,
      action: "plugin:wasm_demo.vfs_read",
      input: { path: "large.bin", offset: 0, maxBytes: 128 },
    });
    expect(boundedSlice.ok, boundedSlice.reason).toBe(true);
    expect(boundedSlice.result).toMatchObject({ bytesRead: 128, truncated: true });

    // 4. VFS blocks symlinks, .git control files, .env/keys, ExclusionPolicy, traversals, drive/UNC/ADS.
    for (const forbidden of [
      ".env",
      ".env.local",
      "server.key",
      ".git",
      ".git/HEAD",
      ".git/hooks/pre-commit",
      ".gitmodules",
      "excluded-dir/notes.txt",
      "escape-link",
      "intra-link",
      "link-dir/nested.txt",
      "/etc/passwd",
      "/workspace/../../etc/passwd",
      "../astra-data/sealed.enc",
      "C:\\Windows\\win.ini",
      "\\\\evil-host\\share\\secret.txt",
      "hello.txt:ads",
    ]) {
      const res = await sb.execute({
        ...readOnlyPlugin,
        action: "plugin:wasm_demo.vfs_read",
        input: { path: forbidden },
      });
      expect(res.ok, forbidden).toBe(false);
      expect(res.blocked, forbidden).toBe(true);
    }

    // Stat on blocked paths also fails closed without leaking existence.
    const statGit = await sb.execute({
      ...readOnlyPlugin,
      action: "plugin:wasm_demo.vfs_stat",
      input: { path: ".git/HEAD" },
    });
    expect(statGit.ok).toBe(false);
    expect(statGit.blocked).toBe(true);

    // 5. Out-of-sandbox direct escape reads remain blocked by Wasmtime.
    for (const escapeTarget of ["/etc/passwd", "/workspace/../../etc/passwd", "../astra-data/sealed.enc"]) {
      const escRes = await sb.execute({
        ...readOnlyPlugin,
        action: "plugin:wasm_demo.escape_read",
        input: { path: escapeTarget },
      });
      expect(escRes.ok, escapeTarget).toBe(false);
      expect(escRes.sandboxBackend).toBe("wasmtime");
    }

    // 6. Zero FS permissions => VFS and direct reads both fail closed.
    const noFsVfs = await sb.execute({
      ...zeroFsPlugin,
      action: "plugin:wasm_demo.vfs_read",
      input: { path: "hello.txt" },
    });
    expect(noFsVfs.ok).toBe(false);
    expect(noFsVfs.blocked).toBe(true);

    const noFsDirect = await sb.execute({
      ...zeroFsPlugin,
      action: "plugin:wasm_demo.read_file",
      input: { path: "hello.txt" },
    });
    expect(noFsDirect.ok).toBe(false);

    // 7. validateWasmPreopenRoot rejects dataDir, $HOME, and filesystem root fail-closed.
    const ctx = { workspace: ws, home, privateDirs: [dataDir] };
    expect((await validateWasmPreopenRoot(dataDir, ctx, exclusionPolicy)).ok).toBe(false);
    expect((await validateWasmPreopenRoot(home, ctx, exclusionPolicy)).ok).toBe(false);
    expect((await validateWasmPreopenRoot("/", ctx, exclusionPolicy)).ok).toBe(false);
  }, testLimit(30_000));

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

  it("supports dual WASI 0.2 (-S p3=n) and WASI 0.3 (-S p3=y) execution in real Wasmtime 51+ and enforces manifest schema rules", async ({
    skip,
  }) => {
    if (!hasRealWasmtime) skip();
    const { publicKey, privateKey } = makeKeyPair();
    const p2Plugin = makeSignedWasmPlugin(privateKey, {
      permissions: ["register_tool"],
      wasiTarget: "wasi-0.2",
    });
    const p3Plugin = makeSignedWasmPlugin(privateKey, {
      permissions: ["register_tool"],
      wasiTarget: "wasi-0.3",
    });

    // Rejects wasiTarget/wasmMaxMemoryMb on non-wasm manifests.
    expect(
      PluginManifestSchema.safeParse({
        ...p2Plugin.manifest,
        runtime: "node",
        entry: "index.mjs",
        wasiTarget: "wasi-0.2",
      }).success,
    ).toBe(false);
    expect(
      PluginManifestSchema.safeParse({
        ...p2Plugin.manifest,
        runtime: "node",
        entry: "index.mjs",
        wasiTarget: undefined,
        wasmMaxMemoryMb: 32,
      }).success,
    ).toBe(false);

    const sb = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
    });
    sandboxes.push(sb);

    const resP2 = await sb.execute({
      ...p2Plugin,
      action: "plugin:wasm_demo.echo",
      input: { message: "dual-wasi-0.2", a: 10, b: 12 },
    });
    expect(resP2.ok, resP2.reason).toBe(true);
    expect(resP2.wasiTarget).toBe("wasi-0.2");
    expect(resP2.result).toMatchObject({
      echo: "dual-wasi-0.2",
      sum: 22,
      envVarCount: 0,
      wasiTarget: "wasi-0.2",
    });

    const resP3 = await sb.execute({
      ...p3Plugin,
      action: "plugin:wasm_demo.echo",
      input: { message: "dual-wasi-0.3", a: 20, b: 22 },
    });
    expect(resP3.ok, resP3.reason).toBe(true);
    expect(resP3.wasiTarget).toBe("wasi-0.3");
    expect(resP3.result).toMatchObject({
      echo: "dual-wasi-0.3",
      sum: 42,
      envVarCount: 0,
      wasiTarget: "wasi-0.3",
    });
  });

  it("gates host_embed on manifest 'embed' permission, enforces strictly local-only (never downloading), and validates batch/length/finite outputs", async ({
    skip,
  }) => {
    if (!hasRealWasmtime) skip();
    const dir = await makeTempDir();
    const { publicKey, privateKey } = makeKeyPair();

    const embedCalls: Array<{ texts: readonly string[]; kind: string }> = [];
    const localMockEmbedder: Embedder = {
      status: () => "ready",
      embed: async (texts, kind) => {
        embedCalls.push({ texts: [...texts], kind });
        return texts.map((t, i) => new Float32Array([t.length / 100, i + 0.5, -0.25]));
      },
    };

    const embedPlugin = makeSignedWasmPlugin(privateKey, {
      permissions: ["register_tool", "embed"],
    });
    const noEmbedPlugin = makeSignedWasmPlugin(privateKey, {
      permissions: ["register_tool"],
    });

    const sb = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      embedder: localMockEmbedder,
      wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
    });
    sandboxes.push(sb);

    // 1. Allowed embed with "embed" permission succeeds and returns finite float vectors.
    const okRes = await sb.execute({
      ...embedPlugin,
      action: "plugin:wasm_demo.embed",
      input: { texts: ["hello local", "astra wasm"], embedKind: "query" },
    });
    expect(okRes.ok, okRes.reason).toBe(true);
    expect(okRes.result).toMatchObject({ dimensions: 3, localOnly: true });
    const vecs = (okRes.result as { vectors: number[][] }).vectors;
    expect(vecs).toHaveLength(2);
    expect(vecs[0]?.every((n) => Number.isFinite(n))).toBe(true);
    expect(embedCalls).toEqual([{ texts: ["hello local", "astra wasm"], kind: "query" }]);

    // 2. Undeclared "embed" permission fails closed without calling embedder.
    const countBefore = embedCalls.length;
    const deniedRes = await sb.execute({
      ...noEmbedPlugin,
      action: "plugin:wasm_demo.embed",
      input: { texts: ["blocked"] },
    });
    expect(deniedRes.ok).toBe(false);
    expect(deniedRes.blocked).toBe(true);
    expect(deniedRes.reason).toMatch(/embed/i);
    expect(embedCalls.length).toBe(countBefore);

    // 3. Host override allowLocalEmbed: false fails closed even when manifest declares "embed".
    const hostDenied = await sb.execute({
      ...embedPlugin,
      action: "plugin:wasm_demo.embed",
      input: { texts: ["host-disabled"] },
      allowLocalEmbed: false,
    });
    expect(hostDenied.ok).toBe(false);
    expect(hostDenied.blocked).toBe(true);

    // 4. Empty / oversized inputs rejected cleanly.
    const emptyRes = await sb.execute({
      ...embedPlugin,
      action: "plugin:wasm_demo.embed",
      input: { texts: [] },
    });
    expect(emptyRes.ok).toBe(false);

    const tooLongRes = await sb.execute({
      ...embedPlugin,
      action: "plugin:wasm_demo.embed",
      input: { texts: ["x".repeat(1300)] },
    });
    expect(tooLongRes.ok).toBe(false);

    // 5. Missing embedder fails cleanly.
    const noEmbedderSb = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
    });
    sandboxes.push(noEmbedderSb);
    const unavailableRes = await noEmbedderSb.execute({
      ...embedPlugin,
      action: "plugin:wasm_demo.embed",
      input: { texts: ["hello"] },
    });
    expect(unavailableRes.ok).toBe(false);
    expect(unavailableRes.reason).toMatch(/unavailable/i);

    // 6. Real LocalEmbedder NOT on disk (even with mayDownload: () => true!) refuses BEFORE downloading!
    const notOnDiskEmbedder = new LocalEmbedder(join(dir, "empty-model-cache"), {
      mayDownload: () => true,
    });
    const noDlRes = await executeMediatedWasmEmbed(
      { kind: "host_embed", id: "e-dl", texts: ["must not download"] },
      { allowEmbed: true, embedder: notOnDiskEmbedder },
      { count: 0 },
    );
    expect(noDlRes.ok).toBe(false);
    expect(noDlRes.blocked).toBe(true);
    expect(noDlRes.error).toMatch(/not downloaded|cannot trigger model downloads/i);

    // 7. Non-finite NaN vector from embedder is rejected cleanly.
    const nanRes = await executeMediatedWasmEmbed(
      { kind: "host_embed", id: "e-nan", texts: ["bad-vec"] },
      {
        allowEmbed: true,
        embedder: { embed: async () => [new Float32Array([0.1, Number.NaN])] },
      },
      { count: 0 },
    );
    expect(nanRes.ok).toBe(false);
    expect(nanRes.error).toMatch(/non-finite/i);
  });

  it("persists per-plugin KV strictly sealed via EncryptedStore (zero plaintext on disk), enforces quotas, plugin isolation, key rotation, and redacts telemetry", async ({
    skip,
  }) => {
    if (!hasRealWasmtime) skip();
    const dir = await makeTempDir();
    const dataDir = join(dir, "sealed-data");
    await mkdir(dataDir, { recursive: true });
    const encStore = new EncryptedStore({
      dataDir,
      passphrase: "wasm-kv-test-passphrase",
    });

    const { publicKey, privateKey } = makeKeyPair();
    const kvPluginA = makeSignedWasmPlugin(privateKey, {
      id: "wasm-kv-alpha",
      permissions: ["register_tool", "kv"],
    });
    const kvPluginB = makeSignedWasmPlugin(privateKey, {
      id: "wasm-kv-beta",
      permissions: ["register_tool", "kv"],
    });
    const noKvPlugin = makeSignedWasmPlugin(privateKey, {
      id: "wasm-kv-denied",
      permissions: ["register_tool"],
    });

    const sb = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      encryptedStore: encStore,
      wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
    });
    sandboxes.push(sb);

    const canaryKey = "user/canary-pref";
    const canaryVal = "CanarySealedWasmKvValue7741";

    // 1. Set, get, list, and verify ZERO plaintext on disk!
    const setRes = await sb.execute({
      ...kvPluginA,
      action: "plugin:wasm_demo.kv_set",
      input: { key: canaryKey, value: canaryVal },
    });
    expect(setRes.ok, setRes.reason).toBe(true);
    expect(setRes.result).toMatchObject({ key: canaryKey, keyCount: 1, sealed: true });

    const expectedSealedName = wasmPluginKvFileName(kvPluginA.manifest.id);
    expect(isWasmPluginKvFileName(expectedSealedName)).toBe(true);
    expect(existsSync(join(dataDir, expectedSealedName))).toBe(true);
    expect(existsSync(join(dataDir, WASM_PLUGIN_KV_DIR))).toBe(false);

    // Scan every file in dataDir: ZERO plaintext canary key, value, or pluginId on disk!
    const allFiles = readdirSync(dataDir);
    for (const file of allFiles) {
      const raw = readFileSync(join(dataDir, file), "utf8");
      expect(raw, file).not.toContain(canaryVal);
      expect(raw, file).not.toContain(canaryKey);
      expect(raw, file).not.toContain(kvPluginA.manifest.id);
    }

    const getRes = await sb.execute({
      ...kvPluginA,
      action: "plugin:wasm_demo.kv_get",
      input: { key: canaryKey },
    });
    expect(getRes.ok, getRes.reason).toBe(true);
    expect(getRes.result).toMatchObject({ key: canaryKey, found: true, value: canaryVal });

    const listRes = await sb.execute({
      ...kvPluginA,
      action: "plugin:wasm_demo.kv_list",
      input: { prefix: "user/" },
    });
    expect(listRes.ok, listRes.reason).toBe(true);
    expect(listRes.result).toMatchObject({ keys: [canaryKey], totalKeys: 1, truncated: false });

    // 2. Cross-plugin isolation: plugin B sees empty namespace and different sealed filename.
    expect(wasmPluginKvFileName(kvPluginA.manifest.id)).not.toBe(
      wasmPluginKvFileName(kvPluginB.manifest.id),
    );
    const crossGet = await sb.execute({
      ...kvPluginB,
      action: "plugin:wasm_demo.kv_get",
      input: { key: canaryKey },
    });
    expect(crossGet.ok, crossGet.reason).toBe(true);
    expect(crossGet.result).toMatchObject({ found: false, value: null });

    // 3. Key rotation re-seals plugin KV transparently and preserves decrypted data.
    await encStore.rotateKey("wasm-kv-rotated-passphrase");
    const afterRotate = await sb.execute({
      ...kvPluginA,
      action: "plugin:wasm_demo.kv_get",
      input: { key: canaryKey },
    });
    expect(afterRotate.ok, afterRotate.reason).toBe(true);
    expect(afterRotate.result).toMatchObject({ found: true, value: canaryVal });

    // 4. Delete removes key cleanly.
    const delRes = await sb.execute({
      ...kvPluginA,
      action: "plugin:wasm_demo.kv_delete",
      input: { key: canaryKey },
    });
    expect(delRes.ok, delRes.reason).toBe(true);
    expect(delRes.result).toMatchObject({ deleted: true, keyCount: 0 });

    const getAfterDel = await sb.execute({
      ...kvPluginA,
      action: "plugin:wasm_demo.kv_get",
      input: { key: canaryKey },
    });
    expect(getAfterDel.ok, getAfterDel.reason).toBe(true);
    expect(getAfterDel.result).toMatchObject({ found: false, value: null });

    // 5. Key format validation & 16 KiB per-value cap enforced fail-closed.
    const badKeyRes = await sb.execute({
      ...kvPluginA,
      action: "plugin:wasm_demo.kv_set",
      input: { key: "../escape", value: "nope" },
    });
    expect(badKeyRes.ok).toBe(false);
    expect(badKeyRes.blocked).toBe(true);

    const bigValRes = await sb.execute({
      ...kvPluginA,
      action: "plugin:wasm_demo.kv_set",
      input: { key: "too-big", value: "x".repeat(16 * 1024 + 1) },
    });
    expect(bigValRes.ok).toBe(false);
    expect(bigValRes.blocked).toBe(true);
    expect(bigValRes.reason).toMatch(/16384|limit/i);

    // Total per-plugin byte quota (256 KiB) enforced across multiple keys.
    const chunk16k = "Q".repeat(16 * 1024 - 16);
    for (let i = 0; i < 16; i += 1) {
      const fillRes = await sb.execute({
        ...kvPluginA,
        action: "plugin:wasm_demo.kv_set",
        input: { key: `quota-${String(i).padStart(2, "0")}`, value: chunk16k },
      });
      expect(fillRes.ok, `fill ${i}: ${fillRes.reason ?? ""}`).toBe(true);
    }
    const overQuotaRes = await sb.execute({
      ...kvPluginA,
      action: "plugin:wasm_demo.kv_set",
      input: { key: "quota-overflow", value: "Z".repeat(4096) },
    });
    expect(overQuotaRes.ok).toBe(false);
    expect(overQuotaRes.blocked).toBe(true);
    expect(overQuotaRes.reason).toMatch(/quota/i);

    // 6. Undeclared "kv" permission fails closed, and missing EncryptedStore fails closed (never writes plaintext).
    const undeclaredKv = await sb.execute({
      ...noKvPlugin,
      action: "plugin:wasm_demo.kv_set",
      input: { key: "k", value: "v" },
    });
    expect(undeclaredKv.ok).toBe(false);
    expect(undeclaredKv.blocked).toBe(true);

    const noStoreSb = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
    });
    sandboxes.push(noStoreSb);
    const unbackedKv = await noStoreSb.execute({
      ...kvPluginA,
      action: "plugin:wasm_demo.kv_set",
      input: { key: "k", value: "v" },
    });
    expect(unbackedKv.ok).toBe(false);
    expect(unbackedKv.blocked).toBe(true);

    // 7. Support bundle telemetry redactor strips all keys, values, and plugin IDs.
    const redacted = redactWasmKvTelemetry([
      {
        pluginId: "wasm-kv-alpha",
        keys: [canaryKey],
        entries: { [canaryKey]: canaryVal },
        totalBytes: 48,
      },
    ]);
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain(canaryKey);
    expect(serialized).not.toContain(canaryVal);
    expect(serialized).not.toContain("wasm-kv-alpha");
    expect(redacted).toMatchObject({ pluginCount: 1, totalKeys: 1, totalBytes: 48, redacted: true });
  }, testLimit(30_000));

  it("mediates WebSocket exchanges DNS-pinned with secret scrubbing, max 1 concurrent socket, SSRF/IPv4-mapped IPv6/metadata/reserved-port/offline blocking", async ({
    skip,
  }) => {
    if (!hasRealWasmtime) skip();
    const allowedWs = await startLocalWsServer(
      (text) =>
        text === "secret-echo"
          ? "ACK token Bearer sk-live-wssecret9876543210 end"
          : `ECHO:${text}`,
      { protocol: "astra.test" },
    );
    const forbiddenWs = await startLocalWsServer(() => "FORBIDDEN_WS");
    const reservedWs = await startLocalWsServer(() => "ASTRA_RESERVED_WS");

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
      reservedLoopbackPorts: () => [reservedWs.port],
      resolveHost: async (host) => {
        if (host === "127.0.0.1" || host === "localhost") return ["127.0.0.1"];
        if (host === "rebind-loopback.example") return ["127.0.0.1"];
        if (host === "rebind-metadata.example") return ["169.254.169.254"];
        if (host === "rebind-private.example") return ["10.0.0.5"];
        if (host === "rebind-v4mapped-loopback.example") return ["::ffff:127.0.0.1"];
        if (host === "rebind-v4mapped-meta.example") return ["::ffff:169.254.169.254"];
        return [];
      },
      wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
    });
    sandboxes.push(sb);

    // 1. Live loopback WebSocket exchange succeeds, sends masked client frames, and scrubs secrets on returned frames!
    const wsOk = await sb.execute({
      ...mcpNetPlugin,
      action: "plugin:wasm_demo.ws_exchange",
      input: {
        url: `ws://127.0.0.1:${allowedWs.port}/socket`,
        protocols: ["astra.test"],
        sendMessages: ["hello-ws", "secret-echo"],
        expectReplies: 2,
      },
      networkDestinations: [`127.0.0.1:${allowedWs.port}`],
    });
    expect(wsOk.ok, wsOk.reason).toBe(true);
    expect(wsOk.sandboxBackend).toBe("wasmtime");
    expect(allowedWs.received).toEqual(["hello-ws", "secret-echo"]);
    expect(allowedWs.allClientFramesMasked()).toBe(true);
    const wsResult = wsOk.result as {
      protocolSelected: string | null;
      messages: string[];
      closedCleanly: boolean;
      mediated: boolean;
    };
    expect(wsResult.mediated).toBe(true);
    expect(wsResult.protocolSelected).toBe("astra.test");
    expect(wsResult.messages[0]).toBe("ECHO:hello-ws");
    expect(wsResult.messages[1]).not.toContain("sk-live-wssecret9876543210");

    // 2. Session-based WS enforces max concurrent sockets = 1!
    const wsSession = await sb.execute({
      ...mcpNetPlugin,
      action: "plugin:wasm_demo.ws_session",
      input: {
        url: `ws://127.0.0.1:${allowedWs.port}/session`,
        message: "session-msg",
        attemptSecondOpen: true,
      },
      networkDestinations: [`127.0.0.1:${allowedWs.port}`],
    });
    expect(wsSession.ok, wsSession.reason).toBe(true);
    expect(wsSession.result).toMatchObject({
      received: "ECHO:session-msg",
      secondOpenBlocked: true,
      mediated: true,
    });
    expect(String((wsSession.result as Record<string, unknown>)["secondOpenError"])).toMatch(
      /concurrent|limit/i,
    );

    // 3. Undeclared network permission fails closed.
    const noNetWs = await sb.execute({
      ...noNetPlugin,
      action: "plugin:wasm_demo.ws_exchange",
      input: { url: `ws://127.0.0.1:${allowedWs.port}/`, sendMessages: ["x"] },
    });
    expect(noNetWs.ok).toBe(false);
    expect(noNetWs.blocked).toBe(true);

    // 4. Unallowlisted port is blocked.
    const wrongPortWs = await sb.execute({
      ...mcpNetPlugin,
      action: "plugin:wasm_demo.ws_exchange",
      input: { url: `ws://127.0.0.1:${forbiddenWs.port}/`, sendMessages: ["x"] },
      networkDestinations: [`127.0.0.1:${allowedWs.port}`],
    });
    expect(wrongPortWs.ok).toBe(false);
    expect(wrongPortWs.blocked).toBe(true);
    expect(forbiddenWs.received).toEqual([]);

    // 5. SSRF protection under read_web: metadata, loopback, private, and IPv4-mapped IPv6 blocked.
    for (const ssrfWsUrl of [
      "ws://169.254.169.254/",
      "ws://rebind-loopback.example/",
      "ws://rebind-metadata.example/",
      "ws://rebind-private.example/",
      "ws://rebind-v4mapped-loopback.example/",
      "ws://rebind-v4mapped-meta.example/",
      "http://127.0.0.1:80/",
    ]) {
      const ssrfRes = await sb.execute({
        ...webNetPlugin,
        action: "plugin:wasm_demo.ws_exchange",
        input: { url: ssrfWsUrl, sendMessages: ["x"] },
      });
      expect(ssrfRes.ok, ssrfWsUrl).toBe(false);
      expect(ssrfRes.blocked, ssrfWsUrl).toBe(true);
    }

    // 6. Reserved Astra loopback port declared in manifest is refused.
    const reservedManifestPlugin = makeSignedWasmPlugin(privateKey, {
      permissions: ["register_tool", "connect_mcp"],
      mcpServer: {
        transport: "http",
        url: `http://127.0.0.1:${reservedWs.port}/mcp`,
        readOnlyAutoAllow: false,
      },
    });
    const reservedRes = await sb.execute({
      ...reservedManifestPlugin,
      action: "plugin:wasm_demo.ws_exchange",
      input: { url: `ws://127.0.0.1:${reservedWs.port}/`, sendMessages: ["x"] },
    });
    expect(reservedRes.ok).toBe(false);
    expect(reservedRes.blocked).toBe(true);
    expect(reservedWs.received).toEqual([]);

    // 7. Offline hold blocks remote WebSocket cleanly.
    const offlineWs = await sb.execute({
      ...webNetPlugin,
      action: "plugin:wasm_demo.ws_exchange",
      input: { url: "wss://example.com/", sendMessages: ["x"] },
      holdRemote: "Offline mode is on.",
    });
    expect(offlineWs.ok).toBe(false);
    expect(offlineWs.reason).toMatch(/Offline mode is on/i);
  }, testLimit(30_000));

  it("enforces R-2 WASM RAM cap via ResourceGovernor (clamping min(manifestCap, governorBudget) and releasing tracked slot in finally)", async ({
    skip,
  }) => {
    if (!hasRealWasmtime) skip();
    const { publicKey, privateKey } = makeKeyPair();

    // Unit check: strict min(manifestCap, governorBudget) clamping.
    const unitGov = new ResourceGovernor({
      cpuRamCapMb: 2048,
      rssBytes: () => 512 * MIB,
      wasmMaxMemoryBytes: 20 * MIB,
    });
    const clamped = computeClampedWasmMemoryBytes({
      requestedMemoryMb: 64,
      manifestMaxMemoryMb: 32,
      resourceGovernor: unitGov,
    });
    expect(clamped.ok).toBe(true);
    if (clamped.ok) {
      expect(clamped.manifestCapBytes).toBe(32 * MIB);
      expect(clamped.governorBudgetBytes).toBe(20 * MIB);
      expect(clamped.memoryBytes).toBe(20 * MIB);
    }

    // Real Wasmtime execution clamped by ResourceGovernor (12 MiB cap vs 64 MiB requested).
    const gov = new ResourceGovernor({
      cpuRamCapMb: 2048,
      rssBytes: () => 512 * MIB,
      wasmMaxMemoryBytes: 12 * MIB,
    });
    const cappedPlugin = makeSignedWasmPlugin(privateKey, {
      permissions: ["register_tool"],
      wasmMaxMemoryMb: 32,
    });

    const sb = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      resourceGovernor: gov,
      wasmMemoryMb: 64,
      wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
    });
    sandboxes.push(sb);

    // 1. Normal execution receives clamped 12 MiB budget and releases slot in finally.
    const okRun = await sb.execute({
      ...cappedPlugin,
      action: "plugin:wasm_demo.echo",
      input: { message: "r2-capped" },
    });
    expect(okRun.ok, okRun.reason).toBe(true);
    expect(okRun.effectiveMemoryBytes).toBe(12 * MIB);
    expect((okRun.result as Record<string, unknown>)["memoryCapBytes"]).toBe(12 * MIB);
    expect(gov.getSnapshot().slots.filter((s) => s.kind === "wasm")).toEqual([]);

    // 2. OOM memory bomb traps at clamped 12 MiB limit AND releases tracked slot cleanly in finally!
    const oomRun = await sb.execute({
      ...cappedPlugin,
      action: "plugin:wasm_demo.memory_bomb",
      timeoutMs: 5_000,
    });
    expect(oomRun.ok).toBe(false);
    expect(oomRun.effectiveMemoryBytes).toBe(12 * MIB);
    expect(oomRun.reason).toMatch(/memory|stack/i);
    expect(gov.getSnapshot().slots.filter((s) => s.kind === "wasm")).toEqual([]);

    // 3. Exhausted ResourceGovernor RAM headroom refuses execution fail-closed.
    const exhaustedGov = new ResourceGovernor({
      cpuRamCapMb: 1024,
      rssBytes: () => 1023 * MIB,
    });
    const exhaustedSb = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      resourceGovernor: exhaustedGov,
      wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
    });
    sandboxes.push(exhaustedSb);
    const blockedRam = await exhaustedSb.execute({
      ...cappedPlugin,
      action: "plugin:wasm_demo.echo",
      input: { message: "should-block" },
    });
    expect(blockedRam.ok).toBe(false);
    expect(blockedRam.blocked).toBe(true);
    expect(blockedRam.reason).toMatch(/RAM|budget|exhausted/i);
    expect(exhaustedGov.getSnapshot().slots.filter((s) => s.kind === "wasm")).toEqual([]);

    // 4. WasmPluginHost wrapper class honors wasmMaxMemoryBytes + resourceGovernor defaults.
    const host = new WasmPluginHost({
      wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
      resourceGovernor: gov,
      wasmMaxMemoryBytes: 10 * MIB,
    });
    const directRes = await host.execute({
      manifest: cappedPlugin.manifest,
      entryBytes: cappedPlugin.entryBytes,
      action: "plugin:wasm_demo.echo",
      input: { message: "host-wrapper" },
      settings: {},
      policyContext: { workspace: tmpdir() },
      platform: process.platform,
      destinations: [],
      allowPublicWeb: false,
      declaresNetwork: false,
      reservedLoopbackPorts: [],
      timeoutMs: 5_000,
      memoryMb: 64,
      fuel: 50_000_000,
    });
    expect(directRes.ok, directRes.reason).toBe(true);
    expect(directRes.effectiveMemoryBytes).toBe(10 * MIB);
    expect(gov.getSnapshot().slots.filter((s) => s.kind === "wasm")).toEqual([]);
  });

  it("unifies 3-tier trust execution (first-party, community-publisher + instant revocation, dev-unsigned runtime hard-lock) and keeps native JS strictly first-party", async ({
    skip,
  }) => {
    if (!hasRealWasmtime) skip();
    const dir = await makeTempDir();
    const ws = join(dir, "workspace");
    const dataDir = join(dir, "sealed-data");
    await mkdir(ws, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(ws, "hello.txt"), "unified-vfs-content", "utf8");

    const encStore = new EncryptedStore({
      dataDir,
      passphrase: "track4-unified-trust-passphrase",
    });
    const keyStore = new CommunityPublisherKeyStore({ encryptedStore: encStore });

    const firstPartyKp = makeKeyPair();
    const communityKp = makeKeyPair();

    const addedCommunityKey = await keyStore.addPublisherKey({
      callerOrigin: "pc-local",
      label: "Community Track4 Publisher",
      publicKeyPem: communityKp.publicKey,
    });

    const httpSrv = await startLocalHttpServer(() => ({
      status: 200,
      body: "SHOULD_NEVER_REACH_FROM_DEV_UNSIGNED",
    }));
    const wsSrv = await startLocalWsServer(() => "SHOULD_NEVER_REACH_WS");

    const sb = new PluginSandbox({
      trustedPublicKeysPem: [firstPartyKp.publicKey],
      communityKeyStore: keyStore,
      workspaceDir: ws,
      encryptedStore: encStore,
      wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
    });
    sandboxes.push(sb);

    // 1. First-party signed WASM executes under trustTier: "first-party".
    const fpPlugin = makeSignedWasmPlugin(firstPartyKp.privateKey, {
      id: "wasm-fp-unified",
      permissions: ["register_tool"],
    });
    const fpRes = await sb.execute({
      ...fpPlugin,
      action: "plugin:wasm_demo.echo",
      input: { message: "first-party-ok", a: 3, b: 4 },
    });
    expect(fpRes.ok, fpRes.reason).toBe(true);
    expect(fpRes.trustTier).toBe("first-party");
    expect((fpRes.result as Record<string, unknown>)["sum"]).toBe(7);

    // 2. Community-signed WASM executes under trustTier: "community-publisher".
    const commPlugin = makeSignedWasmPlugin(communityKp.privateKey, {
      id: "wasm-comm-unified",
      permissions: ["register_tool", "read_workspace", "kv"],
    });
    const commRes = await sb.execute({
      ...commPlugin,
      action: "plugin:wasm_demo.vfs_read",
      input: { path: "hello.txt" },
    });
    expect(commRes.ok, commRes.reason).toBe(true);
    expect(commRes.trustTier).toBe("community-publisher");
    expect(commRes.publisherKeyId).toBe(addedCommunityKey.id);
    expect(commRes.publisherFingerprintSha256).toBe(addedCommunityKey.fingerprintSha256);
    expect((commRes.result as Record<string, unknown>)["content"]).toBe("unified-vfs-content");

    // 3. Revoking the community key IMMEDIATELY invalidates execution fail-closed.
    await keyStore.revokePublisherKey({
      callerOrigin: "pc-local",
      keyId: addedCommunityKey.id,
    });
    const revokedRes = await sb.execute({
      ...commPlugin,
      action: "plugin:wasm_demo.echo",
      input: { message: "must-reject-after-revoke" },
    });
    expect(revokedRes.ok).toBe(false);
    expect(revokedRes.blocked).toBe(true);
    expect(revokedRes.reason).toMatch(/revoked/i);

    // 4. Native JS plugin signed by an ACTIVE community key is ALWAYS rejected fail-closed!
    const communityKp2 = makeKeyPair();
    await keyStore.addPublisherKey({
      callerOrigin: "pc-local",
      label: "Active Community Key 2",
      publicKeyPem: communityKp2.publicKey,
    });
    const nativeBytes = Buffer.from("export default () => ({ ok: true });\n", "utf8");
    const nativeManifest: PluginManifest = {
      id: "native-js-community-blocked",
      name: "Native JS Community Blocked",
      version: "1.0.0",
      author: "Community",
      description: "Must fail closed because community keys are WASM-only.",
      defaultEnabled: false,
      bridgeKind: "custom",
      runtime: "node",
      entry: "index.mjs",
      permissions: ["register_tool"],
      tools: [
        {
          name: "plugin:native_comm.ping",
          description: "Ping",
          requiredScope: "register_tool",
          readOnly: true,
        },
      ],
      sha256: createHash("sha256").update(nativeBytes).digest("hex"),
    };
    const nativeSig = signPluginManifest(nativeManifest, communityKp2.privateKey);
    const nativeRes = await sb.execute({
      manifest: nativeManifest,
      signature: nativeSig,
      entryBytes: nativeBytes,
      action: "plugin:native_comm.ping",
    });
    expect(nativeRes.ok).toBe(false);
    expect(nativeRes.blocked).toBe(true);
    expect(nativeRes.reason).toMatch(/first-party|WASM-only/i);

    // Defense-in-depth: even a faulty/mock trustVerifier returning "community-publisher" for
    // a native JS plugin is rejected fail-closed inside PluginSandbox!
    const faultyVerifier: PluginTrustVerifier = {
      verifyPluginDirectory: async () => ({
        ok: false,
        code: "DIRECTORY_ERROR",
        id: "x",
        reason: "unused",
      }),
      verifyPluginBundle: async () => ({
        ok: true,
        trustTier: "community-publisher",
        id: nativeManifest.id,
        manifest: nativeManifest,
        signature: nativeSig,
        entryBytes: nativeBytes,
        entrySha256: nativeManifest.sha256,
        manifestSha256: createHash("sha256").update(canonicalJsonBytes(nativeManifest)).digest("hex"),
        publisherKeyId: "cpk-fake",
        publisherFingerprintSha256: "a".repeat(64),
      }),
    };
    const defenseSb = new PluginSandbox({
      trustVerifier: faultyVerifier,
      platform: "linux",
    });
    sandboxes.push(defenseSb);
    const defenseNativeRes = await defenseSb.execute({
      manifest: nativeManifest,
      signature: nativeSig,
      entryBytes: nativeBytes,
      action: "plugin:native_comm.ping",
    });
    expect(defenseNativeRes.ok).toBe(false);
    expect(defenseNativeRes.blocked).toBe(true);
    expect(defenseNativeRes.reason).toMatch(/first-party|WASM-only/i);

    // 5. SHA-256-pinned unsigned dev `.wasm` executes pure/RO-VFS/KV, strips secrets/settings,
    //    rejects 1-byte drift, AND hard-locks host_http/host_ws even inside WasmPluginHost!
    const devManifest: PluginManifest = {
      ...makeSignedWasmPlugin(firstPartyKp.privateKey, {
        id: "wasm-dev-quarantined",
        permissions: ["register_tool", "read_workspace", "kv"],
      }).manifest,
    };
    const devEntryBytes = loadExampleWasmBytes();
    const devManifestBytes = Buffer.from(`${JSON.stringify(devManifest, null, 2)}\n`, "utf8");
    await keyStore.pinDevUnsignedWasm({
      callerOrigin: "pc-local",
      pluginId: devManifest.id,
      entrySha256: createHash("sha256").update(devEntryBytes).digest("hex"),
      manifestSha256: createHash("sha256").update(devManifestBytes).digest("hex"),
      manifest: devManifest,
    });

    // Pure + settings stripping (caller-supplied secrets/settings are wiped for dev-unsigned!)
    const devEcho = await sb.execute({
      manifest: devManifest,
      manifestBytes: devManifestBytes,
      signature: null,
      entryBytes: devEntryBytes,
      action: "plugin:wasm_demo.echo",
      input: { message: "dev-unsigned-ok", a: 8, b: 9 },
      settings: { label: "TOP_SECRET_SHOULD_BE_STRIPPED" },
      networkDestinations: [`127.0.0.1:${httpSrv.port}`],
    });
    expect(devEcho.ok, devEcho.reason).toBe(true);
    expect(devEcho.trustTier).toBe("dev-unsigned");
    expect((devEcho.result as Record<string, unknown>)["sum"]).toBe(17);
    expect((devEcho.result as Record<string, unknown>)["settingLabel"]).toBe("");

    // RO VFS + sealed KV work under dev-unsigned
    const devVfs = await sb.execute({
      manifest: devManifest,
      manifestBytes: devManifestBytes,
      signature: null,
      entryBytes: devEntryBytes,
      action: "plugin:wasm_demo.vfs_read",
      input: { path: "hello.txt" },
    });
    expect(devVfs.ok, devVfs.reason).toBe(true);
    expect((devVfs.result as Record<string, unknown>)["content"]).toBe("unified-vfs-content");

    const devKv = await sb.execute({
      manifest: devManifest,
      manifestBytes: devManifestBytes,
      signature: null,
      entryBytes: devEntryBytes,
      action: "plugin:wasm_demo.kv_set",
      input: { key: "dev/key", value: "dev-sealed-value" },
    });
    expect(devKv.ok, devKv.reason).toBe(true);

    // 1-byte drift on manifestBytes or entryBytes is immediately rejected!
    const driftedManifestBytes = Buffer.from(devManifestBytes);
    driftedManifestBytes[driftedManifestBytes.length - 1] = 0x20;
    const driftRes = await sb.execute({
      manifest: devManifest,
      manifestBytes: driftedManifestBytes,
      signature: null,
      entryBytes: devEntryBytes,
      action: "plugin:wasm_demo.echo",
      input: { message: "drifted" },
    });
    expect(driftRes.ok).toBe(false);
    expect(driftRes.blocked).toBe(true);
    expect(driftRes.reason).toMatch(/drifted|SHA-256/i);

    // Direct WasmPluginHost defense-in-depth hard-lock for trustTier: "dev-unsigned":
    // even if a caller passes declaresNetwork: true, destinations, allowPublicWeb: true, and settings,
    // WasmPluginHost unconditionally disables host_http, host_ws, and secrets/settings!
    const directHost = new WasmPluginHost({
      wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
    });
    const devHttpBlocked = await directHost.execute({
      manifest: devManifest,
      entryBytes: devEntryBytes,
      action: "plugin:wasm_demo.broker_http",
      input: { url: `http://127.0.0.1:${httpSrv.port}/probe` },
      settings: { label: "SECRET_SHOULD_NOT_PASS" },
      trustTier: "dev-unsigned",
      policyContext: { workspace: ws },
      platform: process.platform,
      destinations: [{ host: "127.0.0.1", port: httpSrv.port, origin: "user", locality: "this-machine" }],
      allowPublicWeb: true,
      declaresNetwork: true,
      reservedLoopbackPorts: [],
      timeoutMs: 5_000,
      memoryMb: 64,
      fuel: 50_000_000,
    });
    expect(devHttpBlocked.ok).toBe(false);
    expect(devHttpBlocked.blocked).toBe(true);
    expect(devHttpBlocked.trustTier).toBe("dev-unsigned");
    expect(devHttpBlocked.reason).toMatch(/quarantine|hard-locks/i);
    expect(httpSrv.hits).toEqual([]);

    const devWsBlocked = await directHost.execute({
      manifest: devManifest,
      entryBytes: devEntryBytes,
      action: "plugin:wasm_demo.ws_exchange",
      input: { url: `ws://127.0.0.1:${wsSrv.port}/`, sendMessages: ["nope"] },
      settings: { label: "SECRET_SHOULD_NOT_PASS" },
      trustTier: "dev-unsigned",
      policyContext: { workspace: ws },
      platform: process.platform,
      destinations: [{ host: "127.0.0.1", port: wsSrv.port, origin: "user", locality: "this-machine" }],
      allowPublicWeb: true,
      declaresNetwork: true,
      reservedLoopbackPorts: [],
      timeoutMs: 5_000,
      memoryMb: 64,
      fuel: 50_000_000,
    });
    expect(devWsBlocked.ok).toBe(false);
    expect(devWsBlocked.blocked).toBe(true);
    expect(devWsBlocked.trustTier).toBe("dev-unsigned");
    expect(devWsBlocked.reason).toMatch(/quarantine|hard-locks/i);
    expect(wsSrv.received).toEqual([]);

    const devDirectEcho = await directHost.execute({
      manifest: devManifest,
      entryBytes: devEntryBytes,
      action: "plugin:wasm_demo.echo",
      input: { message: "check-stripped-settings" },
      settings: { label: "DIRECT_HOST_SECRET_MUST_BE_WIPED" },
      trustTier: "dev-unsigned",
      policyContext: { workspace: ws },
      platform: process.platform,
      destinations: [{ host: "127.0.0.1", port: httpSrv.port, origin: "user" }],
      allowPublicWeb: true,
      declaresNetwork: true,
      reservedLoopbackPorts: [],
      timeoutMs: 5_000,
      memoryMb: 64,
      fuel: 50_000_000,
    });
    expect(devDirectEcho.ok, devDirectEcho.reason).toBe(true);
    expect((devDirectEcho.result as Record<string, unknown>)["settingLabel"]).toBe("");
  }, testLimit(30_000));

  it("hardens VFS (case-insensitive .GIT/.ENV, trailing dots/spaces, ADS, DOS devices), WS (CRLF, 3xx redirects, NAT64/link-local, malformed RFC 6455 control/binary frames), KV (proto keys & locked store), HTTP (CRLF & scrubbing), and embedder (no-download)", async () => {
    const dir = await makeTempDir();
    const ws = join(dir, "workspace");
    await mkdir(join(ws, ".git"), { recursive: true });
    await mkdir(join(ws, "sub"), { recursive: true });
    await writeFile(join(ws, "hello.txt"), "safe-text", "utf8");
    await writeFile(join(ws, ".env"), "SECRET=1", "utf8");
    await writeFile(join(ws, ".git", "config"), "[core]\n", "utf8");
    await writeFile(join(ws, "secret.pem"), "KEY", "utf8");

    // 1. VFS hardening: case-insensitive .GIT/.ENV, trailing dots/spaces, ADS, invisible Unicode, DOS device names.
    const vfs = new WasmPluginVfs({
      enabled: true,
      mounts: [{ guestPath: "/workspace", realPath: ws, kind: "workspace" }],
      policyContext: { workspace: ws },
      platform: "win32",
    });
    for (const unsafePath of [
      ".GIT/config",
      ".Git/config",
      ".ENV",
      ".ENV.local",
      "hello.txt.",
      "hello.txt ",
      " hello.txt",
      ".env.",
      ".env ",
      "secret.pem.",
      "secret.pem ",
      "sub /nested.txt",
      "hello.txt:Zone.Identifier",
      "NUL",
      "CON.txt",
      "COM1",
      ".e\u200bnv",
    ]) {
      const res = await vfs.readFile({ kind: "host_vfs_read", id: "v", path: unsafePath });
      expect(res.ok, unsafePath).toBe(false);
      expect(res.blocked, unsafePath).toBe(true);
    }

    // 2. WebSocket hardening: CRLF URL/headers/subprotocols, 3xx redirect never followed,
    //    NAT64 & link-local SSRF, RFC 6455 control frame bounds & binary secret scrubbing.
    const redirectTarget = await startLocalWsServer(() => "SHOULD_NEVER_FOLLOW_REDIRECT");
    const redirector = createHttpServer((_req, res) => {
      res.writeHead(302, {
        Location: `ws://127.0.0.1:${redirectTarget.port}/`,
        Connection: "close",
      });
      res.end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, "127.0.0.1", resolve));
    closeCallbacks.push(
      () =>
        new Promise<void>((resolve) => {
          redirector.closeAllConnections();
          redirector.close(() => resolve());
        }),
    );
    const redirectPort = (redirector.address() as { port: number }).port;

    // Malicious WS server emitting protocol violations (fragmented ping, oversized ping, binary secret).
    let maliciousMode: "frag-ping" | "big-ping" | "interleaved" | "binary-secret" = "frag-ping";
    const evilSockets = new Set<Socket>();
    const evilWs = createHttpServer((_req, res) => res.writeHead(426).end());
    evilWs.on("upgrade", (req: IncomingMessage, socket: Socket) => {
      evilSockets.add(socket);
      socket.once("close", () => evilSockets.delete(socket));
      socket.resume();
      const key = String(req.headers["sec-websocket-key"] ?? "");
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "\r\n",
        ].join("\r\n"),
      );
      if (maliciousMode === "frag-ping") {
        // FIN=0, opcode=0x9 (fragmented control frame -> RFC 6455 violation)
        socket.write(Buffer.from([0x09, 0x02, 0x68, 0x69]));
      } else if (maliciousMode === "big-ping") {
        // FIN=1, opcode=0x9, len=126 (130 bytes > 125 control frame cap)
        const payload = Buffer.alloc(130, 0x41);
        socket.write(Buffer.concat([Buffer.from([0x89, 126, 0, 130]), payload]));
      } else if (maliciousMode === "interleaved") {
        // FIN=0 text frame followed by another text frame instead of continuation (0x0)
        socket.write(Buffer.from([0x01, 0x01, 0x41]));
        socket.write(Buffer.from([0x81, 0x01, 0x42]));
      } else if (maliciousMode === "binary-secret") {
        const secretPayload = Buffer.from("Bearer sk-live-binarysecret1234567890", "utf8");
        socket.write(encodeServerWsFrame(secretPayload, 0x2));
      }
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => evilWs.listen(0, "127.0.0.1", resolve));
    closeCallbacks.push(
      () =>
        new Promise<void>((resolve) => {
          for (const sock of evilSockets) sock.destroy();
          evilWs.closeAllConnections();
          evilWs.close(() => resolve());
        }),
    );
    const evilPort = (evilWs.address() as { port: number }).port;

    const wsMgr = new WasmPluginWsManager({
      declaresNetwork: true,
      allowPublicWeb: true,
      destinations: [
        { host: "127.0.0.1", port: redirectPort, origin: "user", locality: "this-machine" },
        { host: "127.0.0.1", port: evilPort, origin: "user", locality: "this-machine" },
      ],
      reservedLoopbackPorts: [],
      resolveHost: async (host) => {
        if (host === "127.0.0.1") return ["127.0.0.1"];
        if (host === "nat64.example") return ["64:ff9b::169.254.169.254"];
        if (host === "linklocal.example") return ["fe80::1"];
        return [];
      },
      events: [],
    });

    try {
      // CRLF in URL, headers, invalid header token, and subprotocols all fail closed.
      const crlfUrl = await wsMgr.open({
        kind: "host_ws_open",
        id: "w1",
        url: `ws://127.0.0.1:${redirectPort}/a\r\nX-Injected: 1`,
      });
      expect(crlfUrl.ok).toBe(false);
      expect(crlfUrl.blocked).toBe(true);

      const crlfHdr = await wsMgr.open({
        kind: "host_ws_open",
        id: "w2",
        url: `ws://127.0.0.1:${redirectPort}/`,
        headers: { "X-Test": "ok\r\nEvil: 1" },
      });
      expect(crlfHdr.ok).toBe(false);
      expect(crlfHdr.blocked).toBe(true);

      const badHdrName = await wsMgr.open({
        kind: "host_ws_open",
        id: "w3",
        url: `ws://127.0.0.1:${redirectPort}/`,
        headers: { "Bad Header": "1" },
      });
      expect(badHdrName.ok).toBe(false);
      expect(badHdrName.blocked).toBe(true);

      const crlfProto = await wsMgr.open({
        kind: "host_ws_open",
        id: "w4",
        url: `ws://127.0.0.1:${redirectPort}/`,
        protocols: ["ok\r\nInjected: 1"],
      });
      expect(crlfProto.ok).toBe(false);
      expect(crlfProto.blocked).toBe(true);

      // 302 redirect is NEVER followed.
      const redirRes = await wsMgr.open({
        kind: "host_ws_open",
        id: "w5",
        url: `ws://127.0.0.1:${redirectPort}/`,
      });
      expect(redirRes.ok).toBe(false);
      expect(redirRes.blocked).toBe(true);
      expect(redirRes.error).toMatch(/redirect|302/i);
      expect(redirectTarget.received).toEqual([]);

      // NAT64 and IPv6 link-local SSRF blocked.
      for (const ssrf of ["ws://nat64.example/", "ws://linklocal.example/", "ws://[64:ff9b::169.254.169.254]/"]) {
        const res = await wsMgr.open({ kind: "host_ws_open", id: "w6", url: ssrf });
        expect(res.ok, ssrf).toBe(false);
        expect(res.blocked, ssrf).toBe(true);
      }

      // Malicious RFC 6455 server frames rejected cleanly.
      for (const mode of ["frag-ping", "big-ping", "interleaved"] as const) {
        maliciousMode = mode;
        const ex = await wsMgr.exchange({
          kind: "host_ws_exchange",
          id: `evil-${mode}`,
          url: `ws://127.0.0.1:${evilPort}/`,
          sendMessages: [],
          expectReplies: 1,
          timeoutMs: 2_000,
        });
        expect(ex.ok, mode).toBe(false);
        expect(ex.error, mode).toMatch(/protocol error/i);
      }

      // Binary frame secret scrubbing.
      maliciousMode = "binary-secret";
      const binRes = await wsMgr.exchange({
        kind: "host_ws_exchange",
        id: "bin-sec",
        url: `ws://127.0.0.1:${evilPort}/`,
        sendMessages: [],
        expectReplies: 1,
        timeoutMs: 2_000,
      });
      expect(binRes.ok, binRes.error).toBe(true);
      const decodedBin = Buffer.from(binRes.messages?.[0] ?? "", "base64").toString("utf8");
      expect(decodedBin).not.toContain("sk-live-binarysecret1234567890");
    } finally {
      wsMgr.closeAll();
    }

    // 3. KV hardening: prototype keys rejected & locked EncryptedStore fails closed even before first write.
    const kvDataDir = join(dir, "kv-locked");
    await mkdir(kvDataDir, { recursive: true });
    const unlockedEnc = new EncryptedStore({ dataDir: kvDataDir, passphrase: "good-password" });
    await unlockedEnc.writeEncrypted("probe.enc", "sealed");
    const wrongPassEnc = new EncryptedStore({ dataDir: kvDataDir, passphrase: "wrong-password" });

    const kvProto = new WasmPluginKvStore({
      pluginId: "kv-hardening-test",
      enabled: true,
      encryptedStore: unlockedEnc,
    });
    for (const badKey of ["__proto__", "constructor", "prototype"]) {
      const r = await kvProto.set({ kind: "host_kv_set", id: "k", key: badKey, value: "x" });
      expect(r.ok, badKey).toBe(false);
      expect(r.blocked, badKey).toBe(true);
    }

    const kvLocked = new WasmPluginKvStore({
      pluginId: "kv-locked-test",
      enabled: true,
      encryptedStore: wrongPassEnc,
    });
    const lockedGet = await kvLocked.get({ kind: "host_kv_get", id: "k1", key: "any" });
    expect(lockedGet.ok).toBe(false);
    expect(lockedGet.blocked).toBe(true);

    // 4. HTTP hardening: CRLF URL & bad header rejected cleanly; secret scrubbed in response body.
    const secretHttp = await startLocalHttpServer(() => ({
      status: 200,
      body: "ok Bearer sk-live-httpsecret9988776655 done",
    }));
    const httpPolicy = {
      declaresNetwork: true,
      destinations: [{ host: "127.0.0.1", port: secretHttp.port, origin: "user" as const }],
      allowPublicWeb: false,
      reservedLoopbackPorts: [],
      events: [],
    };
    const crlfHttp = await executeMediatedWasmHttp(
      { kind: "host_http", id: "h1", url: `http://127.0.0.1:${secretHttp.port}/a\r\nBad: 1` },
      httpPolicy,
      { count: 0 },
    );
    expect(crlfHttp.ok).toBe(false);
    expect(crlfHttp.blocked).toBe(true);

    const badHdrHttp = await executeMediatedWasmHttp(
      {
        kind: "host_http",
        id: "h2",
        url: `http://127.0.0.1:${secretHttp.port}/`,
        headers: { "Invalid Header": "val" },
      },
      httpPolicy,
      { count: 0 },
    );
    expect(badHdrHttp.ok).toBe(false);
    expect(badHdrHttp.blocked).toBe(true);

    const scrubbedHttp = await executeMediatedWasmHttp(
      { kind: "host_http", id: "h3", url: `http://127.0.0.1:${secretHttp.port}/` },
      httpPolicy,
      { count: 0 },
    );
    expect(scrubbedHttp.ok, scrubbedHttp.error).toBe(true);
    expect(scrubbedHttp.body).not.toContain("sk-live-httpsecret9988776655");

    // 5. Embedder hardening: isOnDisk() === false refused even without isLoaded(), and downloading refused.
    const noDiskNoLoaded = await executeMediatedWasmEmbed(
      { kind: "host_embed", id: "e1", texts: ["hi"] },
      {
        allowEmbed: true,
        embedder: {
          isOnDisk: () => false,
          embed: async () => [new Float32Array([1, 2, 3])],
        },
      },
      { count: 0 },
    );
    expect(noDiskNoLoaded.ok).toBe(false);
    expect(noDiskNoLoaded.blocked).toBe(true);

    const downloadingEmbed = await executeMediatedWasmEmbed(
      { kind: "host_embed", id: "e2", texts: ["hi"] },
      {
        allowEmbed: true,
        embedder: {
          status: () => "downloading",
          embed: async () => [new Float32Array([1, 2, 3])],
        },
      },
      { count: 0 },
    );
    expect(downloadingEmbed.ok).toBe(false);
    expect(downloadingEmbed.blocked).toBe(true);

    // 6. Dev-unsigned capability lock catches forbidden capabilities nested inside arrays.
    expect(() =>
      enforceDevUnsignedCapabilityLock({
        runtime: "wasm",
        permissions: ["register_tool"],
        wasi: { grants: [{ network: true }] },
      }),
    ).toThrow(/forbidden capability/i);
  });
});
