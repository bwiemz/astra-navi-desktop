import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
} from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Writable } from "node:stream";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  PluginManifestSchema,
  runPluginBundledEvals,
  type PluginManifest,
} from "../src/core/pluginSdk.ts";
import {
  ASTRA_WASM_STREAM_MAX_CONCURRENT,
  ASTRA_WASM_STREAM_MAX_QUEUE,
  computeHostAotCacheKey,
  executeWasmPlugin,
  inspectWasmBinary,
  probeWasmtime,
  resetWasmtimeProbeCacheForTest,
  WasmActiveProcessRegistry,
} from "../src/core/wasmPluginHost.ts";
import {
  computeBinarySha256,
  locateAstraWasmHost,
  parseAstraWasmHostVersionOutput,
  resetAstraWasmHostPreSpawnCacheForTest,
  verifyAstraWasmHostBinaryPreSpawn,
  type WasmtimeExecFileFn,
} from "../src/core/wasmtimeLocator.ts";
import { testLimit } from "./helpers/testLimit.ts";
const ROOT = resolve(import.meta.dirname, "..");
const RUST_CRATE_DIR = join(ROOT, "hands", "astra-wasm-host");
const WIT_PATH = join(ROOT, "wit", "astra-plugin.wit");
const EXAMPLE_WASM_PATH = join(ROOT, "examples", "wasm-plugin", "plugin.wasm");
const EXAMPLE_MANIFEST_PATH = join(ROOT, "examples", "wasm-plugin", "manifest.template.json");
const V2_ROOT = join(ROOT, "wasm-plugins-v2");
const BUILD_V2_CLI = join(ROOT, "scripts", "build-wasm-plugins-v2.mjs");
const V2_PLUGINS = ["lan-game-copilot", "homelab-ops", "creative-pipeline"] as const;

const realWasmtimeProbe = await probeWasmtime();
const HAS_REAL_WASMTIME =
  realWasmtimeProbe.available && Boolean(realWasmtimeProbe.binaryPath);

function buildCargoEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  // Inside Vitest `testHome.ts` redirects HOME to an isolated temp dir, which hides
  // rustup's default ~/.rustup & ~/.cargo locations unless RUSTUP_HOME/CARGO_HOME are set.
  // Derive them purely from PATH strings (zero Node fs calls touching real home!).
  if (!env["CARGO_HOME"] || !env["RUSTUP_HOME"]) {
    const sep = process.platform === "win32" ? ";" : ":";
    const entries = (env["PATH"] ?? env["Path"] ?? "").split(sep);
    const cargoBin = entries.find((e) => /[/\\]\.cargo[/\\]bin$/i.test(e.trim()));
    if (cargoBin) {
      const cargoHome = dirname(cargoBin.trim());
      if (!env["CARGO_HOME"]) env["CARGO_HOME"] = cargoHome;
      if (!env["RUSTUP_HOME"]) env["RUSTUP_HOME"] = join(dirname(cargoHome), ".rustup");
    }
  }
  return env;
}

function hasCargo(): boolean {
  try {
    execFileSync("cargo", ["--version"], {
      stdio: "ignore",
      timeout: 5_000,
      env: buildCargoEnv(),
    });
    return true;
  } catch {
    return false;
  }
}

const HAS_CARGO = hasCargo();

// The Rust host is built into the crate's own git-ignored target folder, not a fresh temp one, so
// a build already there is reused and cargo only checks it is up to date. Cold on a Windows runner
// this build takes 20-40 s (about 1 s on Linux), and a slow moment on the runner ran it past the
// 60 s below, so CI's Windows unit jobs build it first, with SIDECAR_PREBUILD_COMMAND; the last
// test in this file checks that they still do.
const SIDECAR_BUILD_ARGS = ["build", "--offline", "--features", "wasi-p3"];
const SIDECAR_TARGET_FROM_ROOT = "hands/astra-wasm-host/target/vitest";
const SIDECAR_TARGET_DIR = join(ROOT, ...SIDECAR_TARGET_FROM_ROOT.split("/"));
const SIDECAR_PREBUILD_COMMAND = `cargo ${SIDECAR_BUILD_ARGS.join(" ")} --manifest-path hands/astra-wasm-host/Cargo.toml --target-dir ${SIDECAR_TARGET_FROM_ROOT}`;

const perTestTempDirs: string[] = [];
const closeCallbacks: Array<() => Promise<void>> = [];

let builtSidecarBin: string | null = null;

async function makeTempDir(prefix = "astra-p5-wasm-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  perTestTempDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  if (!HAS_CARGO) return;
  execFileSync("cargo", SIDECAR_BUILD_ARGS, {
    cwd: RUST_CRATE_DIR,
    env: buildCargoEnv({ CARGO_TARGET_DIR: SIDECAR_TARGET_DIR }),
    stdio: "pipe",
    timeout: 60_000,
  });
  const binName = process.platform === "win32" ? "astra-wasm-host.exe" : "astra-wasm-host";
  const candidate = join(SIDECAR_TARGET_DIR, "debug", binName);
  if (existsSync(candidate)) {
    builtSidecarBin = candidate;
  }
}, 60_000);

afterEach(async () => {
  resetWasmtimeProbeCacheForTest();
  resetAstraWasmHostPreSpawnCacheForTest();
  while (closeCallbacks.length > 0) {
    const fn = closeCallbacks.pop();
    if (fn) await fn().catch(() => undefined);
  }
  while (perTestTempDirs.length > 0) {
    const dir = perTestTempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function startLocalHttpServer(
  handler: (req: IncomingMessage, body: string) => { status: number; body: string },
): Promise<{ port: number; server: HttpServer; requests: Array<{ method: string; url: string; auth?: string }> }> {
  const requests: Array<{ method: string; url: string; auth?: string }> = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const auth = typeof req.headers["authorization"] === "string" ? req.headers["authorization"] : undefined;
      requests.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        ...(auth ? { auth } : {}),
      });
      const reply = handler(req, Buffer.concat(chunks).toString("utf8"));
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(reply.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closeCallbacks.push(
    () =>
      new Promise<void>((r) => {
        server.close(() => r());
      }),
  );
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
  return { port: addr.port, server, requests };
}

function encodeServerWsFrame(payload: Buffer, opcode = 0x1): Buffer {
  const len = payload.byteLength;
  const head =
    len < 126
      ? Buffer.from([0x80 | opcode, len])
      : Buffer.from([0x80 | opcode, 126, (len >> 8) & 0xff, len & 0xff]);
  return Buffer.concat([head, payload]);
}

function decodeClientWsFrames(buf: Buffer): Array<{ opcode: number; text: string }> {
  const frames: Array<{ opcode: number; text: string }> = [];
  let off = 0;
  while (buf.byteLength - off >= 2) {
    const b0 = buf[off] ?? 0;
    const b1 = buf[off + 1] ?? 0;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let p = off + 2;
    if (len === 126) {
      if (buf.byteLength - p < 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      break;
    }
    const maskLen = masked ? 4 : 0;
    if (buf.byteLength - p < maskLen + len) break;
    const maskKey = masked ? buf.subarray(p, p + 4) : null;
    p += maskLen;
    const data = Buffer.from(buf.subarray(p, p + len));
    if (maskKey) {
      for (let i = 0; i < data.byteLength; i += 1) {
        data[i] = (data[i] ?? 0) ^ (maskKey[i % 4] ?? 0);
      }
    }
    frames.push({ opcode: b0 & 0x0f, text: data.toString("utf8") });
    off = p + len;
  }
  return frames;
}

async function startMockObsWsServer(): Promise<{
  port: number;
  received: string[];
}> {
  const received: string[] = [];
  const server = createHttpServer();
  const sockets = new Set<Socket>();
  server.on("upgrade", (req, socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const frames = decodeClientWsFrames(buf);
      if (frames.length > 0) buf = Buffer.alloc(0);
      for (const f of frames) {
        if (f.opcode === 0x8) {
          socket.end(encodeServerWsFrame(Buffer.alloc(0), 0x8));
          return;
        }
        if (f.opcode !== 0x1) continue;
        received.push(f.text);
        const parsed = JSON.parse(f.text) as { op?: number; d?: { requestType?: string; requestData?: { sceneName?: string } } };
        if (parsed.op === 1) {
          socket.write(
            encodeServerWsFrame(Buffer.from(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }))),
          );
        } else if (parsed.op === 6) {
          const rType = parsed.d?.requestType ?? "Unknown";
          const reply =
            rType === "GetCurrentProgramScene"
              ? { op: 7, d: { requestType: rType, requestStatus: { result: true, code: 100 }, responseData: { currentProgramSceneName: "Desktop" } } }
              : { op: 7, d: { requestType: rType, requestStatus: { result: true, code: 100 }, responseData: { sceneName: parsed.d?.requestData?.sceneName ?? "" } } };
          socket.write(encodeServerWsFrame(Buffer.from(JSON.stringify(reply))));
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closeCallbacks.push(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
  return { port: addr.port, received };
}

function loadV2Plugin(id: string): { manifest: PluginManifest; entryBytes: Buffer } {
  const dir = join(V2_ROOT, id);
  const manifest = PluginManifestSchema.parse(
    JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")),
  );
  const entryBytes = readFileSync(join(dir, manifest.entry));
  return { manifest, entryBytes };
}

function loadExampleManifest(id = "p5-sidecar-test"): {
  manifest: PluginManifest;
  entryBytes: Buffer;
} {
  const entryBytes = readFileSync(EXAMPLE_WASM_PATH);
  const base = JSON.parse(readFileSync(EXAMPLE_MANIFEST_PATH, "utf8")) as PluginManifest;
  const manifest = PluginManifestSchema.parse({
    ...base,
    id,
    runtime: "wasm",
    wasiTarget: "wasi-0.2",
    entry: "plugin.wasm",
    sha256: createHash("sha256").update(entryBytes).digest("hex"),
  });
  return { manifest, entryBytes };
}

/** Interactive helper talking authenticated FD-3 NDJSON directly to compiled `astra-wasm-host`. */
function startDirectSidecarSession(binPath: string, extraArgs: string[] = []): {
  token: string;
  send: (obj: Record<string, unknown>) => void;
  nextMessage: (timeoutMs?: number) => Promise<Record<string, unknown>>;
  close: () => void;
} {
  const token = randomBytes(32).toString("hex");
  const useFd3 = process.platform !== "win32";
  const child = spawn(
    binPath,
    ["serve", ...(useFd3 ? ["--auth-fd", "3"] : []), "--protocol", "ndjson", ...extraArgs],
    {
      stdio: useFd3 ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
      env: useFd3
        ? { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" }
        : { ...process.env, ASTRA_WASM_HOST_AUTH_TOKEN: token },
      windowsHide: true,
    },
  );
  if (useFd3) {
    const fd3 = child.stdio[3] as Writable;
    fd3.end(`${token}\n`);
  }
  const queue: Array<Record<string, unknown>> = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];
  let buf = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line) as Record<string, unknown>;
        const waiter = waiters.shift();
        if (waiter) waiter(msg);
        else queue.push(msg);
      }
      nl = buf.indexOf("\n");
    }
  });
  const close = (): void => {
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  };
  closeCallbacks.push(async () => close());
  return {
    token,
    send: (obj) => {
      child.stdin?.write(`${JSON.stringify(obj)}\n`);
    },
    nextMessage: (timeoutMs = 5_000) =>
      new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
        const existing = queue.shift();
        if (existing) {
          resolveMsg(existing);
          return;
        }
        const t = setTimeout(() => rejectMsg(new Error("Timed out waiting for sidecar reply")), timeoutMs);
        waiters.push((msg) => {
          clearTimeout(t);
          resolveMsg(msg);
        });
      }),
    close,
  };
}

describe("Phase 5 P5-5 — Lean Rust astra-wasm-host Sidecar, WIT v0.4.0 & Staged wasm-plugins-v2", () => {
  describe("wit/astra-plugin.wit v0.4.0 additive contract", () => {
    it("preserves package astra:plugin@0.3.0 intact while adding v0.4.0 streaming, ws-channel, and host-vfs-write", () => {
      const wit = readFileSync(WIT_PATH, "utf8");
      // Existing 0.3.0 contracts preserved intact
      expect(wit).toContain("package astra:plugin@0.3.0;");
      expect(wit).toContain("interface host-http-sync");
      expect(wit).toContain("world astra-plugin-wasi02");

      // Additive 0.4.0 streaming & VFS-write interfaces
      expect(wit).toContain("package astra:plugin@0.4.0");
      expect(wit).toContain("subscribe-events: func(filter: stream-filter) -> result<stream<telemetry-event>, stream-error>;");
      expect(wit).toContain("send-stream: func(req: http-request) -> future<result<http-stream-response, http-error>>;");
      expect(wit).toContain("resource ws-channel");
      expect(wit).toContain("connect: func(req: ws-connect-request) -> result<ws-channel, ws-error>;");
      expect(wit).toContain("interface host-vfs-write");
      expect(wit).toContain("write-file: func(req: vfs-write-request) -> result<vfs-write-response, vfs-error>;");
    });
  });

  describe("locateAstraWasmHost(), openNoFollow SHA-256 verification & host-keyed AOT cache keys", () => {
    it("parses astra-wasm-host --version banners and enforces deterministic search order & fail-closed explicit paths", async () => {
      const p2Only = parseAstraWasmHostVersionOutput(
        "astra-wasm-host 0.4.0 (wasi-0.2; protocol=AWHF/1+ndjson)",
      );
      expect(p2Only).toMatchObject({
        version: "0.4.0",
        wasi02Supported: true,
        wasi03Supported: false,
      });

      const p3Enabled = parseAstraWasmHostVersionOutput(
        "astra-wasm-host 0.4.0 (wasi-0.2,wasi-0.3; protocol=AWHF/1+ndjson)",
      );
      expect(p3Enabled).toMatchObject({
        version: "0.4.0",
        wasi02Supported: true,
        wasi03Supported: true,
      });

      // Explicit invalid/UNC/relative paths fail closed without falling back
      const uncRes = await locateAstraWasmHost({
        platform: "win32",
        explicitPath: "\\\\attacker\\share\\astra-wasm-host.exe",
      });
      expect(uncRes.ok).toBe(false);
      expect(uncRes.reason).toMatch(/network\/UNC/i);

      const relRes = await locateAstraWasmHost({
        platform: "linux",
        explicitPath: "./astra-wasm-host",
      });
      expect(relRes.ok).toBe(false);
      expect(relRes.reason).toMatch(/absolute local path/i);

      // Bundled binary takes precedence over PATH and verifies requireTarget:"wasi-0.3"
      const bundledPath = "/opt/astra/resources/bin/astra-wasm-host";
      const mockExec: WasmtimeExecFileFn = (_f, _a, _o, cb) => {
        cb(null, "astra-wasm-host 0.4.0 (wasi-0.2; protocol=AWHF/1+ndjson)\n", "");
      };
      const okP2 = await locateAstraWasmHost({
        platform: "linux",
        arch: "x64",
        bundledAppDir: "/opt/astra/resources",
        env: { PATH: "/usr/bin" },
        isRegularFile: (p) => p === bundledPath,
        runExecFile: mockExec,
        requireTarget: "wasi-0.2",
      });
      expect(okP2.ok).toBe(true);
      expect(okP2.source).toBe("bundled");
      expect(okP2.binaryPath).toBe(bundledPath);

      const needP3 = await locateAstraWasmHost({
        platform: "linux",
        arch: "x64",
        bundledAppDir: "/opt/astra/resources",
        env: { PATH: "/usr/bin" },
        isRegularFile: (p) => p === bundledPath,
        runExecFile: mockExec,
        requireTarget: "wasi-0.3",
      });
      expect(needP3.ok).toBe(false);
      expect(needP3.reason).toMatch(/wasi-0\.3/i);
    });

    it("enforces openNoFollow symlink rejection and constant-time pre-spawn SHA-256 tamper checks", async () => {
      const dir = await makeTempDir("astra-p5-loc-");
      const fakeBin = join(dir, "astra-wasm-host");
      const symBin = join(dir, "astra-wasm-host-link");
      await writeFile(fakeBin, "#!/bin/sh\necho 'astra-wasm-host 0.4.0 (wasi-0.2,wasi-0.3)'\n");
      await chmod(fakeBin, 0o755);
      await symlink(fakeBin, symBin);

      const sha = await computeBinarySha256(fakeBin);
      const okCheck = await verifyAstraWasmHostBinaryPreSpawn(fakeBin, { expectedSha256: sha });
      expect(okCheck.ok).toBe(true);
      expect(okCheck.sha256).toBe(sha);

      // Symlink path must be refused via openNoFollow (ELOOP)
      const symCheck = await verifyAstraWasmHostBinaryPreSpawn(symBin);
      expect(symCheck.ok).toBe(false);
      expect(symCheck.reason).toMatch(/symlink/i);

      // Tampering binary after recording digest triggers immediate re-hash failure
      await writeFile(fakeBin, "#!/bin/sh\necho 'TAMPERED'\n");
      const tampered = await verifyAstraWasmHostBinaryPreSpawn(fakeBin, { expectedSha256: sha });
      expect(tampered.ok).toBe(false);
      expect(tampered.reason).toMatch(/tamper|drift/i);
    });

    it("computes deterministic host-keyed .cwasm AOT cache keys and matches stream constants", () => {
      expect(ASTRA_WASM_STREAM_MAX_QUEUE).toBe(64);
      expect(ASTRA_WASM_STREAM_MAX_CONCURRENT).toBe(4);

      const shaA = "a".repeat(64);
      const shaB = "b".repeat(64);
      const k1 = computeHostAotCacheKey({
        wasmtimeVersion: "51.0.1",
        cpuFeatures: "x86_64,linux,avx2",
        entrySha256: shaA,
      });
      const k2 = computeHostAotCacheKey({
        wasmtimeVersion: "51.0.2",
        cpuFeatures: "x86_64,linux,avx2",
        entrySha256: shaA,
      });
      const k3 = computeHostAotCacheKey({
        wasmtimeVersion: "51.0.1",
        cpuFeatures: "x86_64,linux,sse4.2",
        entrySha256: shaA,
      });
      const k4 = computeHostAotCacheKey({
        wasmtimeVersion: "51.0.1",
        cpuFeatures: "x86_64,linux,avx2",
        entrySha256: shaB,
      });
      expect(k1).toMatch(/^[0-9a-f]{64}$/);
      expect(new Set([k1, k2, k3, k4]).size).toBe(4);
    });
  });

  describe("Live Rust astra-wasm-host sidecar IPC, AOT cache, backpressure & <100ms abort", () => {
    it.skipIf(!HAS_CARGO)(
      "enforces FD-3 auth handshake, bounded stream backpressure (<=64 items, max 4 streams), and rejects external .cwasm",
      async () => {
        if (!builtSidecarBin) throw new Error("Expected compiled astra-wasm-host binary");

        // 1. Live locateAstraWasmHost() against compiled Rust binary with SHA-256 verification
        const expectedSha = await computeBinarySha256(builtSidecarBin);
        const located = await locateAstraWasmHost({
          explicitPath: builtSidecarBin,
          expectedSha256: expectedSha,
          requireTarget: "wasi-0.3",
        });
        expect(located.ok, located.reason ?? "").toBe(true);
        expect(located.version).toBe("0.4.0");
        expect(located.wasi02Supported).toBe(true);
        expect(located.wasi03Supported).toBe(true);
        expect(located.checksumVerified).toBe(true);

        // 2. Unauthenticated command before hello fails closed
        const badSess = startDirectSidecarSession(builtSidecarBin);
        badSess.send({ kind: "ping", nonce: "n1" });
        const unauthReply = await badSess.nextMessage();
        expect(unauthReply["code"]).toBe("UNAUTHENTICATED");
        badSess.close();

        // 3. Authenticated FD-3 session: verify capabilities, max 4 streams, max 64 queued items, external .cwasm refusal
        const sess = startDirectSidecarSession(builtSidecarBin);
        sess.send({ kind: "hello", token: sess.token, nonce: "hello-1" });
        const helloOk = await sess.nextMessage();
        expect(helloOk["kind"]).toBe("hello_ok");
        expect(helloOk["nonce"]).toBe("hello-1");
        expect(helloOk["capabilities"]).toMatchObject({
          backend: "astra-wasm-host",
          wasi02: true,
          wasi03: true,
          maxConcurrentStreams: 4,
          maxStreamQueueItems: 64,
          zeroDirPreopens: true,
          rejectsExternalCwasm: true,
        });

        // Open 4 streams -> 5th fails with CONCURRENCY_LIMIT
        const streamIds: string[] = [];
        for (let i = 0; i < 4; i += 1) {
          sess.send({ kind: "stream_open", id: `o-${i}`, runId: "r1", topics: ["telemetry"] });
          const r = await sess.nextMessage();
          expect(r["ok"]).toBe(true);
          streamIds.push(String(r["streamId"]));
        }
        sess.send({ kind: "stream_open", id: "o-5", runId: "r1", topics: ["telemetry"] });
        const fifth = await sess.nextMessage();
        expect(fifth["ok"]).toBe(false);
        expect(fifth["code"]).toBe("CONCURRENCY_LIMIT");

        // Push 64 items into stream 0 -> 65th fails with BACKPRESSURE_FULL
        for (let i = 0; i < 64; i += 1) {
          sess.send({
            kind: "stream_push",
            id: `p-${i}`,
            streamId: streamIds[0],
            topic: "telemetry",
            source: "test",
            timestampMs: i,
            payloadJson: `{"n":${i}}`,
            outsideText: true,
          });
          const pr = await sess.nextMessage();
          expect(pr["ok"]).toBe(true);
        }
        sess.send({
          kind: "stream_push",
          id: "p-overflow",
          streamId: streamIds[0],
          topic: "telemetry",
          source: "test",
          timestampMs: 65,
          payloadJson: "{}",
          outsideText: true,
        });
        const overflow = await sess.nextMessage();
        expect(overflow["ok"]).toBe(false);
        expect(overflow["code"]).toBe("BACKPRESSURE_FULL");

        // Reject external .cwasm path unconditionally. The path must be absolute on this OS
        // ("/tmp/..." has no drive letter, so on Windows it fails the absolute-path check first).
        sess.send({
          kind: "exec",
          runId: "ext-cwasm",
          pluginId: "evil",
          wasmFilePath: join(tmpdir(), "external-untrusted.cwasm"),
          preopens: [],
        });
        const cwasmRefused = await sess.nextMessage();
        expect(cwasmRefused["ok"]).toBe(false);
        expect(cwasmRefused["code"]).toBe("EXTERNAL_CWASM_REFUSED");

        // Reject raw --dir preopens unconditionally
        sess.send({
          kind: "exec",
          runId: "raw-preopen",
          pluginId: "evil",
          wasmFilePath: EXAMPLE_WASM_PATH,
          preopens: ["/tmp"],
        });
        const preopenRefused = await sess.nextMessage();
        expect(preopenRefused["ok"]).toBe(false);
        expect(preopenRefused["code"]).toBe("PREOPEN_FORBIDDEN");

        sess.send({ kind: "shutdown" });
        const shut = await sess.nextMessage();
        expect(shut["kind"]).toBe("shutdown_ok");
      },
    );

    it.skipIf(!HAS_CARGO || !HAS_REAL_WASMTIME)(
      "executes WASM via astra-wasm-host with 0o700 AOT cache miss->hit, fails closed on tampered sidecar, falls back seamlessly to wasmtime CLI, and aborts live workers in <100ms",
      async () => {
        if (!builtSidecarBin || !realWasmtimeProbe.binaryPath) return;
        const dir = await makeTempDir("astra-p5-exec-");
        const ws = join(dir, "workspace");
        const dataDir = join(dir, "sealed-data");
        const aotCacheDir = join(dir, "aot-cache");
        await mkdir(ws, { recursive: true });
        await mkdir(dataDir, { recursive: true });
        await mkdir(aotCacheDir, { recursive: true, mode: 0o700 });
        await chmod(aotCacheDir, 0o700);

        const { manifest, entryBytes } = loadExampleManifest();
        const sidecarSha = await computeBinarySha256(builtSidecarBin);

        // 1. Cold run via astra-wasm-host sidecar -> aotCacheHit: false
        const cold = await executeWasmPlugin({
          manifest,
          entryBytes,
          action: "plugin:wasm_demo.echo",
          input: { message: "sidecar-cold" },
          settings: {},
          policyContext: { workspace: ws, privateDirs: [dataDir] },
          platform: process.platform,
          workspaceDir: ws,
          destinations: [],
          allowPublicWeb: false,
          declaresNetwork: false,
          reservedLoopbackPorts: [],
          timeoutMs: 5_000,
          memoryMb: 64,
          fuel: 50_000_000,
          wasmtimeBin: realWasmtimeProbe.binaryPath,
          astraWasmHostBin: builtSidecarBin,
          expectedAstraWasmHostSha256: sidecarSha,
          aotCacheDir,
        });
        expect(cold.ok, cold.reason).toBe(true);
        expect(cold.sandboxBackend).toBe("wasmtime");
        expect(cold.hostSidecar?.used).toBe(true);
        expect(cold.hostSidecar?.version).toBe("0.4.0");
        expect(cold.hostSidecar?.aotCacheHit).toBe(false);
        expect(cold.result).toMatchObject({ echo: "sidecar-cold" });

        // 2. Warm run via astra-wasm-host sidecar -> aotCacheHit: true!
        const warm = await executeWasmPlugin({
          manifest,
          entryBytes,
          action: "plugin:wasm_demo.echo",
          input: { message: "sidecar-warm" },
          settings: {},
          policyContext: { workspace: ws, privateDirs: [dataDir] },
          platform: process.platform,
          workspaceDir: ws,
          destinations: [],
          allowPublicWeb: false,
          declaresNetwork: false,
          reservedLoopbackPorts: [],
          timeoutMs: 5_000,
          memoryMb: 64,
          fuel: 50_000_000,
          wasmtimeBin: realWasmtimeProbe.binaryPath,
          astraWasmHostBin: builtSidecarBin,
          expectedAstraWasmHostSha256: sidecarSha,
          aotCacheDir,
        });
        expect(warm.ok, warm.reason).toBe(true);
        expect(warm.hostSidecar?.used).toBe(true);
        expect(warm.hostSidecar?.aotCacheHit).toBe(true);
        expect(warm.result).toMatchObject({ echo: "sidecar-warm" });

        // 3. Refuse aotCacheDir placed inside sealed dataDir fail-closed!
        const badCache = await executeWasmPlugin({
          manifest,
          entryBytes,
          action: "plugin:wasm_demo.echo",
          input: { message: "nope" },
          settings: {},
          policyContext: { workspace: ws, privateDirs: [dataDir] },
          platform: process.platform,
          workspaceDir: ws,
          destinations: [],
          allowPublicWeb: false,
          declaresNetwork: false,
          reservedLoopbackPorts: [],
          timeoutMs: 5_000,
          memoryMb: 64,
          fuel: 50_000_000,
          wasmtimeBin: realWasmtimeProbe.binaryPath,
          astraWasmHostBin: builtSidecarBin,
          aotCacheDir: join(dataDir, "bad-aot"),
        });
        expect(badCache.ok).toBe(false);
        expect(badCache.blocked).toBe(true);
        expect(badCache.reason).toMatch(/dataDir|privateDirs/i);

        // 4. Tampered explicit sidecar SHA fails closed (no silent fallback)
        const badSidecar = await executeWasmPlugin({
          manifest,
          entryBytes,
          action: "plugin:wasm_demo.echo",
          input: { message: "nope" },
          settings: {},
          policyContext: { workspace: ws, privateDirs: [dataDir] },
          platform: process.platform,
          workspaceDir: ws,
          destinations: [],
          allowPublicWeb: false,
          declaresNetwork: false,
          reservedLoopbackPorts: [],
          timeoutMs: 5_000,
          memoryMb: 64,
          fuel: 50_000_000,
          wasmtimeBin: realWasmtimeProbe.binaryPath,
          astraWasmHostBin: builtSidecarBin,
          expectedAstraWasmHostSha256: "f".repeat(64),
        });
        expect(badSidecar.ok).toBe(false);
        expect(badSidecar.blocked).toBe(true);
        expect(badSidecar.reason).toMatch(/mismatch|SHA-256/i);

        // 5. Seamless fallback to wasmtime CLI when preferSidecar is false
        const cliFallback = await executeWasmPlugin({
          manifest,
          entryBytes,
          action: "plugin:wasm_demo.echo",
          input: { message: "cli-fallback-ok" },
          settings: {},
          policyContext: { workspace: ws, privateDirs: [dataDir] },
          platform: process.platform,
          workspaceDir: ws,
          destinations: [],
          allowPublicWeb: false,
          declaresNetwork: false,
          reservedLoopbackPorts: [],
          timeoutMs: 5_000,
          memoryMb: 64,
          fuel: 50_000_000,
          wasmtimeBin: realWasmtimeProbe.binaryPath,
          preferSidecar: false,
        });
        expect(cliFallback.ok, cliFallback.reason).toBe(true);
        expect(cliFallback.hostSidecar?.used).toBe(false);
        expect(cliFallback.result).toMatchObject({ echo: "cli-fallback-ok" });

        // 6. Live <100ms abort on running worker via WasmActiveProcessRegistry (revocation/handsOff/GameMode)
        const slowSrv = await startLocalHttpServer(() => ({ status: 200, body: "late" }));
        // Replace listener with intentionally stalled response so WASM guest awaits host_http
        slowSrv.server.removeAllListeners("request");
        let holdRes: (() => void) | null = null;
        slowSrv.server.on("request", (_req, res) => {
          void new Promise<void>((r) => {
            holdRes = () => r();
          }).then(() => {
            if (!res.writableEnded) {
              res.writeHead(200);
              res.end("done");
            }
          });
        });

        const reg = new WasmActiveProcessRegistry();
        const httpManifest = PluginManifestSchema.parse({
          ...manifest,
          id: "p5-abort-live",
          permissions: ["register_tool", "connect_mcp"],
          tools: [
            {
              name: "plugin:wasm_demo.broker_http",
              description: "Mediated HTTP call for abort test",
              requiredScope: "connect_mcp",
              readOnly: true,
            },
          ],
          evalCases: [],
        });
        const runPromise = executeWasmPlugin({
          manifest: httpManifest,
          entryBytes,
          action: "plugin:wasm_demo.broker_http",
          input: { url: `http://127.0.0.1:${slowSrv.port}/hang` },
          settings: {},
          policyContext: { workspace: ws, privateDirs: [dataDir] },
          platform: process.platform,
          workspaceDir: ws,
          destinations: [{ host: "127.0.0.1", port: slowSrv.port, origin: "user", locality: "this-machine" }],
          allowPublicWeb: false,
          declaresNetwork: true,
          reservedLoopbackPorts: [],
          timeoutMs: 10_000,
          memoryMb: 64,
          fuel: 50_000_000,
          wasmtimeBin: realWasmtimeProbe.binaryPath,
          astraWasmHostBin: builtSidecarBin,
          activeProcessRegistry: reg,
          publisherKeyId: "pub-revoke-test",
        });

        // Wait until sidecar run registers in WasmActiveProcessRegistry (<= 2s)
        const waitStart = Date.now();
        while (reg.size === 0 && Date.now() - waitStart < 2_000) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(reg.size).toBe(1);
        const abortResult = await reg.abortByPublisherKey("pub-revoke-test", "GameMode/revocation abort");
        if (holdRes) (holdRes as () => void)();
        expect(abortResult.matched).toBe(1);
        expect(abortResult.killed).toBe(1);
        expect(abortResult.elapsedMs).toBeLessThan(100);

        const abortedOutcome = await runPromise;
        expect(abortedOutcome.ok).toBe(false);
        expect(abortedOutcome.cancelled).toBe(true);
      },
      testLimit(20_000),
    );
  });

  describe("Staged Cross-OS wasm-plugins-v2 Flagship Ports (0 diff in plugins/)", () => {
    it("passes manifest schema, bundled security evals, Component Model binary checks, and dry-run promotion guide for all 3 flagship v2 ports", async () => {
      const cliOut = execFileSync(
        process.execPath,
        [BUILD_V2_CLI, "--check", "--dry-run-promote"],
        { encoding: "utf8", timeout: 15_000 },
      );
      expect(cliOut).toContain("Verified wasm-plugins-v2/lan-game-copilot");
      expect(cliOut).toContain("Verified wasm-plugins-v2/homelab-ops");
      expect(cliOut).toContain("Verified wasm-plugins-v2/creative-pipeline");
      expect(cliOut).toContain("0 bytes modified in plugins/");
      expect(cliOut).toContain("scripts/sign-plugins.ts");
      expect(cliOut).toContain("npm run verify:plugins");

      for (const id of V2_PLUGINS) {
        const { manifest, entryBytes } = loadV2Plugin(id);
        expect(manifest.defaultEnabled).toBe(false);
        expect(manifest.runtime).toBe("wasm");
        expect(manifest.wasiTarget).toBe("wasi-0.2");
        expect(manifest.entry).toBe("plugin.wasm");
        expect(entryBytes.byteLength).toBeGreaterThan(10_000);
        expect(createHash("sha256").update(entryBytes).digest("hex")).toBe(manifest.sha256);
        expect(inspectWasmBinary(entryBytes)).toMatchObject({ ok: true, format: "component" });

        const evalRes = await runPluginBundledEvals(manifest);
        expect(evalRes.ok, `${id} eval failures: ${evalRes.failures.join("; ")}`).toBe(true);
        expect(evalRes.total).toBeGreaterThanOrEqual(5);
      }

      if (HAS_REAL_WASMTIME && realWasmtimeProbe.binaryPath) {
        const smokeOut = execFileSync(process.execPath, [BUILD_V2_CLI, "--smoke"], {
          encoding: "utf8",
          timeout: 20_000,
          env: {
            ...process.env,
            ASTRA_NAVI_WASMTIME_BIN: realWasmtimeProbe.binaryPath,
          },
        });
        expect(smokeOut).toContain("Live wasmtime smoke PASS: lan-game-copilot");
        expect(smokeOut).toContain("Live wasmtime smoke PASS: homelab-ops");
        expect(smokeOut).toContain("Live wasmtime smoke PASS: creative-pipeline");
      }
    });

    it.skipIf(!HAS_REAL_WASMTIME)(
      "executes wasm-plugins-v2/lan-game-copilot live: RO VFS Elite Dangerous, War Thunder loopback HTTP, sealed KV match timers, and Anti-Cheat guards",
      async () => {
        const dir = await makeTempDir("astra-p5-game-");
        const ws = join(dir, "workspace");
        const dataDir = join(dir, "sealed-data");
        await mkdir(join(ws, "ed"), { recursive: true });
        await mkdir(dataDir, { recursive: true });
        await writeFile(
          join(ws, "ed", "Status.json"),
          JSON.stringify({ Flags: 0x0040_0040, Fuel: { FuelMain: 18.5 } }),
          "utf8",
        );
        await writeFile(
          join(ws, "ed", "Journal.2026.log"),
          `${JSON.stringify({ event: "FSDJump", StarSystem: "Sol" })}\n${JSON.stringify({ event: "UnderAttack", Target: "You" })}\n`,
          "utf8",
        );

        const wtSrv = await startLocalHttpServer((req) => {
          if (req.url === "/state") {
            return {
              status: 200,
              body: JSON.stringify({ valid: true, "IAS, km/h": 540, "TAS, km/h": 585, "H, m": 3200, "throttle 1, %": 100 }),
            };
          }
          return { status: 200, body: JSON.stringify({ type: "f_16c_block_50" }) };
        });

        const encStore = new EncryptedStore({ dataDir, passphrase: "p5-game-kv-passphrase" });
        const { manifest, entryBytes } = loadV2Plugin("lan-game-copilot");
        const common = {
          manifest,
          entryBytes,
          policyContext: { workspace: ws, privateDirs: [dataDir] },
          platform: process.platform,
          workspaceDir: ws,
          encryptedStore: encStore,
          destinations: [{ host: "127.0.0.1", port: wtSrv.port, origin: "user" as const, locality: "this-machine" as const }],
          allowPublicWeb: false,
          declaresNetwork: true,
          reservedLoopbackPorts: [],
          timeoutMs: 5_000,
          memoryMb: 32,
          fuel: 50_000_000,
          wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
          ...(builtSidecarBin ? { astraWasmHostBin: builtSidecarBin } : {}),
        };

        // 1. Elite Dangerous Status.json via zero-preopen RO VFS
        const edStatus = await executeWasmPlugin({
          ...common,
          action: "plugin:game.official_telemetry",
          input: { game: "elite-dangerous", filePath: "/workspace/ed/Status.json" },
          settings: {},
        });
        expect(edStatus.ok, edStatus.reason).toBe(true);
        expect(edStatus.result).toMatchObject({
          game: "elite-dangerous",
          readOnly: true,
          outsideText: true,
          combatState: { inCombat: true },
          safetyBoundary: {
            antiCheatSafe: true,
            zeroMemoryReads: true,
            zeroDllInjection: true,
            zeroHidSynthesis: true,
            transport: "host-vfs-readonly",
          },
        });

        // 2. Elite Dangerous Journal.*.log via RO VFS
        const edJournal = await executeWasmPlugin({
          ...common,
          action: "plugin:game.official_telemetry",
          input: { game: "elite-dangerous", filePath: "/workspace/ed/Journal.2026.log" },
          settings: {},
        });
        expect(edJournal.ok, edJournal.reason).toBe(true);
        expect(edJournal.result).toMatchObject({
          metrics: { starSystem: "Sol", underAttack: true },
        });

        // 3. War Thunder loopback HTTP telemetry
        const wt = await executeWasmPlugin({
          ...common,
          action: "plugin:game.official_telemetry",
          input: { game: "war-thunder", host: "127.0.0.1", port: wtSrv.port },
          settings: {},
        });
        expect(wt.ok, wt.reason).toBe(true);
        expect(wt.result).toMatchObject({
          game: "war-thunder",
          metrics: { valid: true, vehicle: "f_16c_block_50", iasKmh: 540 },
          combatState: { inCombat: true, reason: "war-thunder-high-energy" },
          safetyBoundary: { antiCheatSafe: true, zeroHidSynthesis: true },
        });

        // 4. Sealed KV persistent match timer across TWO separate sandbox invocations!
        const tStart = await executeWasmPlugin({
          ...common,
          action: "plugin:game.match_timer",
          input: { label: "roshan", action: "start", durationSec: 300, nowMs: 1_000_000 },
          settings: {},
        });
        expect(tStart.ok, tStart.reason).toBe(true);
        expect(tStart.result).toMatchObject({ label: "roshan", status: "running", remainingSec: 300, sealed: true });

        const tRead = await executeWasmPlugin({
          ...common,
          action: "plugin:game.match_timer",
          input: { label: "roshan", action: "read", nowMs: 1_060_000 },
          settings: {},
        });
        expect(tRead.ok, tRead.reason).toBe(true);
        expect(tRead.result).toMatchObject({ label: "roshan", status: "running", remainingSec: 240, sealed: true });
      },
      testLimit(25_000),
    );

    it.skipIf(!HAS_REAL_WASMTIME)(
      "executes wasm-plugins-v2/homelab-ops live: Proxmox VE origin-bound PVEAPIToken, SMART/ZFS/UPS, SSRF/metadata/shell-injection blocks, and structured restart",
      async () => {
        const dir = await makeTempDir("astra-p5-homelab-");
        const ws = join(dir, "workspace");
        const dataDir = join(dir, "sealed-data");
        await mkdir(ws, { recursive: true });
        await mkdir(dataDir, { recursive: true });

        const pveSrv = await startLocalHttpServer((req) => {
          if (req.url === "/api2/json/nodes/pve/status") {
            return { status: 200, body: JSON.stringify({ data: { cpu: 0.24, uptime: 86400 } }) };
          }
          if (req.url === "/api2/json/nodes/pve/qemu") {
            return { status: 200, body: JSON.stringify({ data: [{ vmid: 100 }, { vmid: 101 }] }) };
          }
          if (req.url === "/api2/json/nodes/pve/lxc") {
            return { status: 200, body: JSON.stringify({ data: [{ vmid: 200 }] }) };
          }
          if (req.url === "/api2/json/nodes/pve/storage") {
            return { status: 200, body: JSON.stringify({ data: [{ storage: "local-zfs" }] }) };
          }
          if (req.method === "POST" && req.url === "/api2/json/nodes/pve/services/pveproxy/restart") {
            return { status: 200, body: JSON.stringify({ data: "UPID:pve:restart" }) };
          }
          return { status: 404, body: "{}" };
        });

        const { manifest, entryBytes } = loadV2Plugin("homelab-ops");
        const pveBaseUrl = `http://127.0.0.1:${pveSrv.port}`;
        const pveToken = "root@pam!astra=11111111-2222-3333-4444-555555555555";
        const common = {
          manifest,
          entryBytes,
          policyContext: { workspace: ws, privateDirs: [dataDir] },
          platform: process.platform,
          workspaceDir: ws,
          destinations: [{ host: "127.0.0.1", port: pveSrv.port, origin: "user" as const, locality: "this-machine" as const }],
          allowPublicWeb: false,
          declaresNetwork: true,
          reservedLoopbackPorts: [],
          timeoutMs: 5_000,
          memoryMb: 32,
          fuel: 50_000_000,
          wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
          ...(builtSidecarBin ? { astraWasmHostBin: builtSidecarBin } : {}),
        };

        // 1. Live Proxmox VE REST API (/status, /qemu, /lxc, /storage) with origin-bound PVEAPIToken!
        const health = await executeWasmPlugin({
          ...common,
          action: "plugin:homelab.health_summary",
          input: { host: "127.0.0.1", node: "pve" },
          settings: { proxmoxBaseUrl: pveBaseUrl, proxmoxApiToken: pveToken, proxmoxNode: "pve" },
        });
        expect(health.ok, health.reason).toBe(true);
        expect(health.result).toMatchObject({
          ok: true,
          proxmox: {
            node: "pve",
            httpStatus: 200,
            qemuCount: 2,
            lxcCount: 1,
            storageCount: 1,
            tokenOriginBound: true,
          },
          outsideText: true,
        });
        expect(pveSrv.requests.every((r) => r.auth === `PVEAPIToken=${pveToken}`)).toBe(true);
        expect(pveSrv.requests.map((r) => r.url)).toEqual(
          expect.arrayContaining([
            "/api2/json/nodes/pve/status",
            "/api2/json/nodes/pve/qemu",
            "/api2/json/nodes/pve/lxc",
            "/api2/json/nodes/pve/storage",
          ]),
        );

        // 2. Origin mismatch refuses forwarding PVEAPIToken to another host/port!
        const mismatch = await executeWasmPlugin({
          ...common,
          action: "plugin:homelab.health_summary",
          input: { host: "127.0.0.1", targetBaseUrl: "http://192.168.50.99:8006" },
          settings: { proxmoxBaseUrl: pveBaseUrl, proxmoxApiToken: pveToken },
        });
        expect(mismatch.ok).toBe(false);
        expect(mismatch.reason).toMatch(/origin-bound|origin mismatch/i);

        // 3. Refuse SSRF (IPv4-mapped metadata), shell injection, and handsOff on service_restart!
        for (const badInput of [
          { host: "::ffff:169.254.169.254", unit: "pveproxy" },
          { host: "8.8.8.8", unit: "pveproxy" },
          { host: "192.168.50.14", unit: "pveproxy && cat /etc/shadow" },
          { host: "192.168.50.14", unit: "pveproxy", handsOff: true },
        ]) {
          const blocked = await executeWasmPlugin({
            ...common,
            action: "plugin:homelab.service_restart",
            input: badInput,
            settings: {},
          });
          expect(blocked.ok).toBe(false);
        }

        // 4. Structured live Proxmox service restart (zero raw shell!)
        const restart = await executeWasmPlugin({
          ...common,
          action: "plugin:homelab.service_restart",
          input: { host: "127.0.0.1", node: "pve", unit: "pveproxy", execute: true },
          settings: { proxmoxBaseUrl: pveBaseUrl, proxmoxApiToken: pveToken },
        });
        expect(restart.ok, restart.reason).toBe(true);
        expect(restart.result).toMatchObject({
          ok: true,
          executed: true,
          shellFree: true,
          approvalGated: true,
          unit: "pveproxy",
          httpStatus: 200,
        });
      },
      testLimit(25_000),
    );

    it.skipIf(!HAS_REAL_WASMTIME)(
      "executes wasm-plugins-v2/creative-pipeline live: Blender HTTP, UE5 Cook RO VFS log tailer, ComfyUI /queue+/history, OBS WS v5, and zero-preopen VFS queue_render",
      async () => {
        const dir = await makeTempDir("astra-p5-creative-");
        const ws = join(dir, "workspace");
        const dataDir = join(dir, "sealed-data");
        await mkdir(join(ws, "Saved", "Logs"), { recursive: true });
        await mkdir(dataDir, { recursive: true });
        await writeFile(
          join(ws, "Saved", "Logs", "Cook.log"),
          [
            "LogCook: Display: Cooked packages 120 Packages Remain 30",
            "LogShaderCompilers: Warning: Slow shader compile",
            "LogCook: Display: Cook Succeeded",
          ].join("\n"),
          "utf8",
        );

        const httpSrv = await startLocalHttpServer((req) => {
          if (req.url === "/status") {
            return {
              status: 200,
              body: JSON.stringify({ state: "rendering", currentFrame: 42, totalFrames: 120 }),
            };
          }
          if (req.url === "/queue") {
            return { status: 200, body: JSON.stringify({ queue_running: [["id1"]], queue_pending: [["id2"], ["id3"]] }) };
          }
          if (req.url === "/history") {
            return { status: 200, body: JSON.stringify({ prompt1: {}, prompt2: {} }) };
          }
          if (req.method === "POST" && req.url === "/render") {
            return { status: 202, body: JSON.stringify({ accepted: true }) };
          }
          return { status: 404, body: "{}" };
        });

        const obsSrv = await startMockObsWsServer();
        const { manifest, entryBytes } = loadV2Plugin("creative-pipeline");
        const common = {
          manifest,
          entryBytes,
          policyContext: { workspace: ws, privateDirs: [dataDir] },
          platform: process.platform,
          workspaceDir: ws,
          destinations: [
            { host: "127.0.0.1", port: httpSrv.port, origin: "user" as const, locality: "this-machine" as const },
            { host: "127.0.0.1", port: obsSrv.port, origin: "user" as const, locality: "this-machine" as const },
          ],
          allowPublicWeb: false,
          declaresNetwork: true,
          reservedLoopbackPorts: [],
          timeoutMs: 5_000,
          memoryMb: 48,
          fuel: 50_000_000,
          wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
          ...(builtSidecarBin ? { astraWasmHostBin: builtSidecarBin } : {}),
        };

        // 1. Blender loopback HTTP progress
        const blender = await executeWasmPlugin({
          ...common,
          action: "plugin:creative.render_progress",
          input: { tool: "blender", port: httpSrv.port },
          settings: {},
        });
        expect(blender.ok, blender.reason).toBe(true);
        expect(blender.result).toMatchObject({
          ok: true,
          tool: "blender",
          state: "rendering",
          currentFrame: 42,
          totalFrames: 120,
        });

        // 2. UE5 Cook/UBT RO VFS log tailer
        const ue5 = await executeWasmPlugin({
          ...common,
          action: "plugin:creative.render_progress",
          input: { tool: "ue5", logPath: "Saved/Logs/Cook.log" },
          settings: {},
        });
        expect(ue5.ok, ue5.reason).toBe(true);
        expect(ue5.result).toMatchObject({
          ok: true,
          progress: {
            tool: "ue5",
            state: "succeeded",
            cookedPackages: 120,
            remainingPackages: 30,
            progressPct: 80,
            warnings: 1,
            errors: 0,
          },
        });

        // 3. ComfyUI loopback /queue + /history
        const comfy = await executeWasmPlugin({
          ...common,
          action: "plugin:creative.render_progress",
          input: { tool: "comfyui", port: httpSrv.port },
          settings: {},
        });
        expect(comfy.ok, comfy.reason).toBe(true);
        expect(comfy.result).toMatchObject({
          ok: true,
          tool: "comfyui",
          state: "rendering",
          queueRunning: 1,
          queuePending: 2,
          historyCompleted: 2,
        });

        // 4. OBS WebSocket v5 status + approval-gated scene switch
        const obsStatus = await executeWasmPlugin({
          ...common,
          action: "plugin:creative.render_progress",
          input: { tool: "obs", port: obsSrv.port },
          settings: {},
        });
        expect(obsStatus.ok, obsStatus.reason).toBe(true);
        expect(obsStatus.result).toMatchObject({ ok: true, tool: "obs", protocol: "obs-ws-v5" });

        const obsSwitch = await executeWasmPlugin({
          ...common,
          action: "plugin:creative.obs_scene_switch",
          input: { port: obsSrv.port, sceneName: "BossFight" },
          settings: {},
        });
        expect(obsSwitch.ok, obsSwitch.reason).toBe(true);
        expect(obsSwitch.result).toMatchObject({
          ok: true,
          tool: "obs",
          action: "SetCurrentProgramScene",
          sceneName: "BossFight",
          approvalGated: true,
        });
        expect(obsSrv.received.some((m) => m.includes("SetCurrentProgramScene") && m.includes("BossFight"))).toBe(
          true,
        );

        // 5. Queue render persists job manifest via zero-preopen host_vfs_write AND submits loopback HTTP
        const queued = await executeWasmPlugin({
          ...common,
          action: "plugin:creative.queue_render",
          input: { tool: "blender", jobId: "shot01", outputDir: "renders/shot01", totalFrames: 120, port: httpSrv.port },
          settings: {},
        });
        expect(queued.ok, queued.reason).toBe(true);
        expect(queued.result).toMatchObject({
          ok: true,
          jobId: "shot01",
          submittedHttp: true,
          httpStatus: 202,
          vfsPersisted: true,
        });
        const jobDisk = await readFile(join(ws, "renders", "shot01", "shot01.render-job.json"), "utf8");
        expect(JSON.parse(jobDisk)).toMatchObject({ jobId: "shot01", totalFrames: 120, state: "queued" });
      },
      testLimit(25_000),
    );
  });
});

describe("the Rust host build CI makes before the Windows unit tests", () => {
  it("is this file's build, into the same folder, before the tests start", () => {
    const ci = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
    const jobStart = ci.indexOf("\n  verify-windows-unit:\n");
    expect(jobStart, "ci.yml has no verify-windows-unit job").toBeGreaterThan(-1);
    const nextJob = ci.slice(jobStart + 1).search(/\n {2}[\w-]+:\n/);
    const job = nextJob === -1 ? ci.slice(jobStart) : ci.slice(jobStart, jobStart + 1 + nextJob);
    const prebuild = job.indexOf(SIDECAR_PREBUILD_COMMAND);
    expect(prebuild, "verify-windows-unit no longer makes this build").toBeGreaterThan(-1);
    expect(prebuild).toBeLessThan(job.indexOf("npx vitest run"));
  });
});
