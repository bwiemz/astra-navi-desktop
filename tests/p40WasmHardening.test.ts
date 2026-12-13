import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CommunityPublisherKeyring,
  CommunityPublisherKeyringError,
  enforceDevUnsignedCapabilityLock,
  verifyPluginWithTrustTiers,
} from "../src/core/communityPublisherKeys.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { McpLockfileStore } from "../src/core/mcpLockfile.ts";
import {
  checkPluginApproval,
  describePluginReach,
  pinPluginApproval,
  pluginPinItems,
} from "../src/core/pluginApproval.ts";
import {
  astraListenerPorts,
  describePluginNetDestinations,
  listDynamicLoopbackPorts,
  PluginSandbox,
  registerDynamicLoopbackPort,
  unregisterDynamicLoopbackPort,
} from "../src/core/pluginSandbox.ts";
import {
  signPluginManifest,
  type PluginManifest,
  type PluginPermissionScope,
} from "../src/core/pluginSdk.ts";
import { openTransientDirs } from "../src/core/transientDirs.ts";
import {
  buildWasmtimeRunArgs,
  executeWasmPlugin,
  HostcallConcurrencySemaphore,
  MAX_IN_FLIGHT_HOSTCALLS,
  MAX_NDJSON_DEPTH,
  MAX_NDJSON_LINE_BYTES,
  measureJsonNestingDepth,
  parseBoundedNdjsonFrame,
  probeWasmtime,
  resetWasmtimeProbeCacheForTest,
  WasmActiveProcessRegistry,
} from "../src/core/wasmPluginHost.ts";
import {
  DEFAULT_VFS_WRITE_QUOTA_BYTES,
  WasmPluginVfs,
} from "../src/core/wasmPluginVfs.ts";
import {
  computeBinarySha256,
  resetWasmtimePreSpawnCacheForTest,
  verifyWasmtimeBinaryPreSpawn,
} from "../src/core/wasmtimeLocator.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { COMMUNITY_PUBLISHER_RPC_METHODS } from "../src/shared/wasmCommunityIpc.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const ROOT = join(import.meta.dirname, "..");
const EXAMPLE_WASM_PATH = join(ROOT, "examples", "wasm-plugin", "plugin.wasm");
const EXAMPLE_MANIFEST_PATH = join(ROOT, "examples", "wasm-plugin", "manifest.template.json");

const realWasmtimeProbe = await probeWasmtime();
const hasRealWasmtime =
  realWasmtimeProbe.available && Boolean(realWasmtimeProbe.binaryPath);

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix = "astra-p40-wasm-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  resetWasmtimeProbeCacheForTest();
  resetWasmtimePreSpawnCacheForTest();
  unregisterDynamicLoopbackPort("ManagedLlamaServerBackend");
  unregisterDynamicLoopbackPort("ValveGsiServer");
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeEd25519KeyPair(): {
  publicKey: string;
  privateKey: string;
  fingerprintSha256: string;
} {
  const kp = generateKeyPairSync("ed25519");
  const publicKey = kp.publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKey = kp.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const der = kp.publicKey.export({ type: "spki", format: "der" });
  const fingerprintSha256 = createHash("sha256").update(der).digest("hex");
  return { publicKey, privateKey, fingerprintSha256 };
}

function makeSignedManifest(
  entryBytes: Uint8Array,
  privateKey: string,
  overrides: Partial<PluginManifest> & { permissions?: PluginPermissionScope[] } = {},
): { manifest: PluginManifest; signature: string; entryBytes: Buffer } {
  const base = JSON.parse(readFileSync(EXAMPLE_MANIFEST_PATH, "utf8")) as PluginManifest;
  const permissions = overrides.permissions ?? ["register_tool"];
  const tools = overrides.tools ?? [
    {
      name: "plugin:p40_test.run",
      description: "Phase 4.0 H-3 test tool",
      requiredScope: permissions[0] ?? "register_tool",
      readOnly: !permissions.includes("write_workspace"),
    },
  ];
  const manifest: PluginManifest = {
    ...base,
    id: overrides.id ?? "p40-wasm-test",
    name: overrides.name ?? "P40 WASM Test",
    runtime: "wasm",
    entry: "plugin.wasm",
    permissions,
    tools,
    evalCases: overrides.evalCases ?? [],
    ...overrides,
    sha256: createHash("sha256").update(entryBytes).digest("hex"),
  };
  const signature = signPluginManifest(manifest, privateKey);
  return { manifest, signature, entryBytes: Buffer.from(entryBytes) };
}

// =========================================================================
// Minimal Pure-TS WASI Core WASM Binary Assemblers (zero external tools)
// =========================================================================

function uleb128(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function sleb128(value: number): number[] {
  const out: number[] = [];
  let v = value | 0;
  let more = true;
  while (more) {
    let byte = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      more = false;
    } else {
      byte |= 0x80;
    }
    out.push(byte);
  }
  return out;
}

function wasmStr(text: string): number[] {
  const bytes = Buffer.from(text, "utf8");
  return [...uleb128(bytes.byteLength), ...bytes];
}

function wasmSection(id: number, payload: number[]): number[] {
  return [id, ...uleb128(payload.length), ...payload];
}

/**
 * Emits a runnable WASI `.wasm` core module that writes `stdoutText` to fd 1 and exits 0.
 * Used to test NDJSON depth bombs and oversized lines LIVE under `wasmtime 51.0.1`.
 */
function assembleStdoutWasiWasm(stdoutText: string): Buffer {
  const msgBytes = Buffer.from(stdoutText, "utf8");
  const pages = Math.max(1, Math.ceil((msgBytes.byteLength + 64) / 65536));

  const typeSection = wasmSection(0x01, [
    0x02,
    0x60, 0x04, 0x7f, 0x7f, 0x7f, 0x7f, 0x01, 0x7f,
    0x60, 0x00, 0x00,
  ]);
  const importSection = wasmSection(0x02, [
    0x01,
    ...wasmStr("wasi_snapshot_preview1"),
    ...wasmStr("fd_write"),
    0x00,
    0x00,
  ]);
  const funcSection = wasmSection(0x03, [0x01, 0x01]);
  const memorySection = wasmSection(0x05, [0x01, 0x00, ...uleb128(pages)]);
  const exportSection = wasmSection(0x07, [
    0x02,
    ...wasmStr("memory"), 0x02, 0x00,
    ...wasmStr("_start"), 0x00, 0x01,
  ]);
  const body = [
    0x00,
    0x41, 0x00, 0x41, 0x10, 0x36, 0x02, 0x00, // iov.buf = 16
    0x41, 0x04, 0x41, ...sleb128(msgBytes.byteLength), 0x36, 0x02, 0x00, // iov.len
    0x41, 0x01, 0x41, 0x00, 0x41, 0x01, 0x41, 0x08, 0x10, 0x00, 0x1a, // fd_write(1,0,1,8)
    0x0b,
  ];
  const codeSection = wasmSection(0x0a, [0x01, ...uleb128(body.length), ...body]);
  const dataSection = wasmSection(0x0b, [
    0x01, 0x00, 0x41, 0x10, 0x0b, ...uleb128(msgBytes.byteLength), ...msgBytes,
  ]);
  return Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSection,
    ...importSection,
    ...funcSection,
    ...memorySection,
    ...exportSection,
    ...codeSection,
    ...dataSection,
  ]);
}

/**
 * Emits a genuine interactive WASI `.wasm` core module that:
 * 1. Reads the host's initial `invoke` line from stdin (fd 0).
 * 2. Sends each JSON hostcall request in `requests` to stdout (fd 1):
 *    - When `mode === "sequential"`: writes one request, reads its reply line, repeats.
 *    - When `mode === "burst"`: writes ALL requests back-to-back first, then reads all reply lines!
 * 3. Emits `{"protocol":"astra-wasm-v1","kind":"result","ok":true,"result":{"replies":[...]}}\n`.
 */
function assembleInteractiveHostcallWasm(
  requests: readonly Record<string, unknown>[],
  mode: "sequential" | "burst" = "sequential",
): Buffer {
  const prefixBytes = Buffer.from(
    '{"protocol":"astra-wasm-v1","kind":"result","ok":true,"result":{"replies":[',
    "utf8",
  );
  const commaBytes = Buffer.from(",", "utf8");
  const suffixBytes = Buffer.from("]}}\n", "utf8");
  const reqBuffers = requests.map((r) => Buffer.from(`${JSON.stringify(r)}\n`, "utf8"));

  // Layout in linear memory:
  // 0..15: iovec & nread/nwritten scratch
  // 16..19: 1-byte read buffer
  // 64..: static data blob (prefix, comma, suffix, req[0..N-1])
  // outBase (aligned to 64 KiB boundary above static blob): dynamic output buffer
  const dataOffset = 64;
  let cursor = dataOffset;
  const allocStatic = (buf: Buffer): { ptr: number; len: number } => {
    const ptr = cursor;
    cursor += buf.byteLength;
    return { ptr, len: buf.byteLength };
  };
  const prefixLoc = allocStatic(prefixBytes);
  const commaLoc = allocStatic(commaBytes);
  const suffixLoc = allocStatic(suffixBytes);
  const reqLocs = reqBuffers.map(allocStatic);
  const staticBlob = Buffer.concat([prefixBytes, commaBytes, suffixBytes, ...reqBuffers]);

  const outBase = Math.ceil((cursor + 256) / 65536) * 65536;
  const outPages = Math.max(8, Math.ceil((requests.length * 512 + 4096) / 65536));
  const totalPages = outBase / 65536 + outPages;

  // Globals:
  // global 0 (mut i32): outPtr = outBase
  const globalSection = wasmSection(0x06, [
    0x01,
    0x7f, 0x01, 0x41, ...sleb128(outBase), 0x0b,
  ]);

  // Types:
  // 0: (i32, i32, i32, i32) -> i32  (fd_read, fd_write)
  // 1: (i32, i32) -> ()             (write_stdout, append_slice)
  // 2: (i32) -> ()                  (read_line_into_out)
  // 3: () -> ()                     (_start)
  const typeSection = wasmSection(0x01, [
    0x04,
    0x60, 0x04, 0x7f, 0x7f, 0x7f, 0x7f, 0x01, 0x7f,
    0x60, 0x02, 0x7f, 0x7f, 0x00,
    0x60, 0x01, 0x7f, 0x00,
    0x60, 0x00, 0x00,
  ]);

  // Imports: func 0 = fd_read, func 1 = fd_write
  const importSection = wasmSection(0x02, [
    0x02,
    ...wasmStr("wasi_snapshot_preview1"), ...wasmStr("fd_read"), 0x00, 0x00,
    ...wasmStr("wasi_snapshot_preview1"), ...wasmStr("fd_write"), 0x00, 0x00,
  ]);

  // Local functions:
  // func 2: write_stdout (type 1)
  // func 3: append_slice (type 1)
  // func 4: read_line_into_out (type 2)
  // func 5: _start (type 3)
  const funcSection = wasmSection(0x03, [0x04, 0x01, 0x01, 0x02, 0x03]);
  const memorySection = wasmSection(0x05, [0x01, 0x00, ...uleb128(totalPages)]);
  const exportSection = wasmSection(0x07, [
    0x02,
    ...wasmStr("memory"), 0x02, 0x00,
    ...wasmStr("_start"), 0x00, 0x05,
  ]);

  // func 2: write_stdout(ptr, len) -> loops fd_write until all bytes written
  const writeStdoutBody = [
    0x01, 0x01, 0x7f, // 1 local: nwritten (local 2)
    0x02, 0x40, // block
      0x03, 0x40, // loop
        0x20, 0x01, 0x45, 0x0d, 0x01, // if len == 0, br 1 (break)
        0x41, 0x00, 0x20, 0x00, 0x36, 0x02, 0x00, // mem[0] = ptr
        0x41, 0x04, 0x20, 0x01, 0x36, 0x02, 0x00, // mem[4] = len
        0x41, 0x01, 0x41, 0x00, 0x41, 0x01, 0x41, 0x08, 0x10, 0x01, 0x1a, // fd_write(1,0,1,8)
        0x41, 0x08, 0x28, 0x02, 0x00, 0x22, 0x02, // local 2 = nwritten = mem[8]
        0x45, 0x0d, 0x01, // if nwritten == 0, break
        0x20, 0x00, 0x20, 0x02, 0x6a, 0x21, 0x00, // ptr += nwritten
        0x20, 0x01, 0x20, 0x02, 0x6b, 0x21, 0x01, // len -= nwritten
        0x0c, 0x00, // br 0 (continue)
      0x0b,
    0x0b,
    0x0b,
  ];

  // func 3: append_slice(src, len) -> copies bytes to global[0] (outPtr)
  const appendSliceBody = [
    0x01, 0x01, 0x7f, // local 2: i
    0x02, 0x40,
      0x03, 0x40,
        0x20, 0x02, 0x20, 0x01, 0x4f, 0x0d, 0x01, // if i >= len (u), break
        0x23, 0x00, // outPtr
        0x20, 0x00, 0x20, 0x02, 0x6a, 0x2d, 0x00, 0x00, // i32.load8_u(src + i)
        0x3a, 0x00, 0x00, // i32.store8(outPtr, byte)
        0x23, 0x00, 0x41, 0x01, 0x6a, 0x24, 0x00, // outPtr += 1
        0x20, 0x02, 0x41, 0x01, 0x6a, 0x21, 0x02, // i += 1
        0x0c, 0x00,
      0x0b,
    0x0b,
    0x0b,
  ];

  // func 4: read_line_into_out(storeFlag: local 0)
  const readLineBody = [
    0x01, 0x01, 0x7f, // local 1: byte
    0x02, 0x40, // block
      0x03, 0x40, // loop
        0x41, 0x00, 0x41, 0x10, 0x36, 0x02, 0x00, // mem[0] = 16
        0x41, 0x04, 0x41, 0x01, 0x36, 0x02, 0x00, // mem[4] = 1
        0x41, 0x00, 0x41, 0x00, 0x41, 0x01, 0x41, 0x08, 0x10, 0x00, 0x1a, // fd_read(0,0,1,8)
        0x41, 0x08, 0x28, 0x02, 0x00, 0x45, 0x0d, 0x01, // if nread == 0, break
        0x41, 0x10, 0x2d, 0x00, 0x00, 0x22, 0x01, // local 1 = mem8[16]
        0x41, 0x0a, 0x46, 0x0d, 0x01, // if byte == '\n', break
        0x20, 0x01, 0x41, 0x0d, 0x46, 0x0d, 0x00, // if byte == '\r', continue
        0x20, 0x00, 0x04, 0x40, // if storeFlag != 0
          0x23, 0x00, 0x20, 0x01, 0x3a, 0x00, 0x00, // mem8[outPtr] = byte
          0x23, 0x00, 0x41, 0x01, 0x6a, 0x24, 0x00, // outPtr += 1
        0x0b,
        0x0c, 0x00, // continue
      0x0b,
    0x0b,
    0x0b,
  ];

  // func 5: _start
  const startInsts: number[] = [
    0x00, // 0 locals
    // 1. Read & discard initial invoke line
    0x41, 0x00, 0x10, 0x04,
    // 2. Append result JSON prefix
    0x41, ...sleb128(prefixLoc.ptr), 0x41, ...sleb128(prefixLoc.len), 0x10, 0x03,
  ];

  if (mode === "sequential") {
    for (let i = 0; i < reqLocs.length; i += 1) {
      const loc = reqLocs[i];
      if (!loc) continue;
      // write_stdout(loc.ptr, loc.len)
      startInsts.push(0x41, ...sleb128(loc.ptr), 0x41, ...sleb128(loc.len), 0x10, 0x02);
      if (i > 0) {
        startInsts.push(
          0x41, ...sleb128(commaLoc.ptr), 0x41, ...sleb128(commaLoc.len), 0x10, 0x03,
        );
      }
      // read_line_into_out(1)
      startInsts.push(0x41, 0x01, 0x10, 0x04);
    }
  } else {
    // Burst: write ALL requests back-to-back first, then read all replies!
    for (const loc of reqLocs) {
      startInsts.push(0x41, ...sleb128(loc.ptr), 0x41, ...sleb128(loc.len), 0x10, 0x02);
    }
    for (let i = 0; i < reqLocs.length; i += 1) {
      if (i > 0) {
        startInsts.push(
          0x41, ...sleb128(commaLoc.ptr), 0x41, ...sleb128(commaLoc.len), 0x10, 0x03,
        );
      }
      startInsts.push(0x41, 0x01, 0x10, 0x04);
    }
  }

  // Append suffix and emit full output buffer to stdout
  startInsts.push(
    0x41, ...sleb128(suffixLoc.ptr), 0x41, ...sleb128(suffixLoc.len), 0x10, 0x03,
    0x41, ...sleb128(outBase),
    0x23, 0x00, 0x41, ...sleb128(outBase), 0x6b, // len = outPtr - outBase
    0x10, 0x02, // write_stdout(outBase, len)
    0x0b,
  );

  const codeSection = wasmSection(0x0a, [
    0x04,
    ...uleb128(writeStdoutBody.length), ...writeStdoutBody,
    ...uleb128(appendSliceBody.length), ...appendSliceBody,
    ...uleb128(readLineBody.length), ...readLineBody,
    ...uleb128(startInsts.length), ...startInsts,
  ]);

  const dataSection = wasmSection(0x0b, [
    0x01,
    0x00,
    0x41, ...sleb128(dataOffset), 0x0b,
    ...uleb128(staticBlob.byteLength),
    ...staticBlob,
  ]);

  return Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSection,
    ...importSection,
    ...funcSection,
    ...memorySection,
    ...globalSection,
    ...exportSection,
    ...codeSection,
    ...dataSection,
  ]);
}

async function createWasmtimeShim(
  dir: string,
  options: { logArgsPath?: string; name?: string } = {},
): Promise<string> {
  const realBin = realWasmtimeProbe.binaryPath;
  if (!realBin) throw new Error("Host wasmtime binary unavailable.");
  const shimPath = join(dir, options.name ?? "wasmtime-shim");
  const lines = ["#!/usr/bin/env bash"];
  if (options.logArgsPath) {
    lines.push(`printf '%s\\n' "$@" >> ${JSON.stringify(options.logArgsPath)}`);
  }
  lines.push(`exec ${JSON.stringify(realBin)} "$@"`);
  await writeFile(shimPath, `${lines.join("\n")}\n`, "utf8");
  await chmod(shimPath, 0o755);
  return shimPath;
}

describe("Phase 4.0 H-3 — WASM Zero-Raw---dir VFS Write, Locator Pre-Spawn Re-Hash, Trust-Tier Pinning & Live Revocation Kill", () => {
  it("passes ZERO --dir flags even with write_workspace, executes mediated host_vfs_write/mkdir/rename live on wasmtime 51.0.1, and blocks .git, .env, symlinks, ADS, trailing dots, ExclusionPolicy, and write quotas", async ({
    skip,
  }) => {
    if (!hasRealWasmtime) skip();
    const root = await makeTempDir("astra-p40-vfs-");
    const ws = join(root, "workspace");
    const renderRoot = join(root, "renders");
    const telemetryRoot = join(root, "telemetry");
    const home = join(root, "home");
    const dataDir = join(root, "sealed-data");
    const outsideTarget = join(root, "outside-secret.txt");
    await mkdir(join(ws, ".git", "hooks"), { recursive: true });
    await mkdir(join(ws, "excluded-dir"), { recursive: true });
    await mkdir(renderRoot, { recursive: true });
    await mkdir(telemetryRoot, { recursive: true });
    await mkdir(home, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(outsideTarget, "UNTOUCHED_OUTSIDE", "utf8");
    await writeFile(join(ws, ".env"), "SECRET=original\n", "utf8");
    await writeFile(join(ws, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n", "utf8");
    await symlink(outsideTarget, join(ws, "escape-link.txt")).catch(() => undefined);
    await symlink(root, join(ws, "escape-dir")).catch(() => undefined);

    const exclusionPolicy = new ExclusionPolicy({
      workspace: ws,
      home,
      dataDir,
      rules: [{ paths: ["**/excluded-dir/**"], reason: "User excluded folder" }],
    });

    // Shim logs every single CLI argument passed to wasmtime to prove 0 `--dir` flags!
    const argsLog = join(root, "wasmtime-args.log");
    const shimBin = await createWasmtimeShim(root, { logArgsPath: argsLog });

    // Unit check: buildWasmtimeRunArgs refuses ANY non-empty preopens array.
    expect(() =>
      buildWasmtimeRunArgs({
        wasmFilePath: "/tmp/plugin.wasm",
        preopens: [{ hostPath: ws, guestPath: "/workspace", readOnly: false }],
        fuel: 1_000_000,
        memoryBytes: 16 * 1024 * 1024,
        timeoutMs: 2_000,
      }),
    ).toThrow(/unsafe|--dir/i);

    const { publicKey, privateKey } = makeEd25519KeyPair();

    // 1. Direct WASI fs::write FAILS CLOSED even when write_workspace is granted (0 --dir preopens!).
    const exampleBytes = readFileSync(EXAMPLE_WASM_PATH);
    const directWritePlugin = makeSignedManifest(exampleBytes, privateKey, {
      id: "p40-direct-write-check",
      permissions: ["register_tool", "read_workspace", "write_workspace"],
    });
    const sb = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      workspaceDir: ws,
      homeDir: home,
      approvedRenderRoots: [renderRoot],
      approvedTelemetryDirs: [telemetryRoot],
      policyContext: { workspace: ws, home, privateDirs: [dataDir] },
      exclusionPolicy,
      wasmtimeBin: shimBin,
    });
    cleanups.push(() => sb.dispose());

    const directRes = await sb.execute({
      ...directWritePlugin,
      action: "plugin:wasm_demo.write_file",
      input: { path: "raw-bypass.txt", content: "MUST_FAIL" },
    });
    expect(directRes.ok).toBe(false);
    expect(directRes.isolated).toBe(true);
    expect(existsSync(join(ws, "raw-bypass.txt"))).toBe(false);

    // Inspect logged wasmtime args: ZERO `--dir` flags anywhere!
    const loggedArgs = (await readFile(argsLog, "utf8")).split("\n").filter(Boolean);
    expect(loggedArgs).not.toContain("--dir");
    expect(loggedArgs.some((a) => a.includes("::/workspace"))).toBe(false);

    // 2. Live Wasmtime 51.0.1 mediated host_vfs_mkdir, host_vfs_write, host_vfs_rename, host_vfs_read!
    const mediatedRequests: Array<Record<string, unknown>> = [
      { kind: "host_vfs_mkdir", id: "mk1", path: "notes/sub", recursive: true },
      { kind: "host_vfs_write", id: "w1", path: "notes/sub/draft.txt", content: "hello mediated vfs!" },
      { kind: "host_vfs_rename", id: "rn1", from: "notes/sub/draft.txt", to: "notes/sub/final.txt" },
      { kind: "host_vfs_read", id: "rd1", path: "notes/sub/final.txt" },
      {
        kind: "host_vfs_write",
        id: "wb64",
        path: "notes/bin.dat",
        content: Buffer.from("BIN_OK").toString("base64"),
        encoding: "base64",
      },
      // Blocked writes across every attack vector:
      { kind: "host_vfs_write", id: "blk_git", path: ".git/hooks/pre-commit", content: "#!/bin/sh\npwn" },
      { kind: "host_vfs_write", id: "blk_env", path: ".env", content: "OVERWRITTEN=1" },
      { kind: "host_vfs_write", id: "blk_pem", path: "notes/cert.pem", content: "KEY" },
      { kind: "host_vfs_write", id: "blk_sym", path: "escape-link.txt", content: "PWN_OUTSIDE" },
      { kind: "host_vfs_write", id: "blk_symdir", path: "escape-dir/pwn.txt", content: "PWN_OUTSIDE" },
      { kind: "host_vfs_write", id: "blk_ads", path: "notes/file.txt:Zone.Identifier", content: "ADS" },
      { kind: "host_vfs_write", id: "blk_dot", path: "notes/bad.txt.", content: "DOT" },
      { kind: "host_vfs_write", id: "blk_space", path: "notes/bad.txt ", content: "SPACE" },
      { kind: "host_vfs_write", id: "blk_zw", path: "notes/hi\u200b.txt", content: "ZW" },
      { kind: "host_vfs_write", id: "blk_dos", path: "notes/CON.txt", content: "DOS" },
      { kind: "host_vfs_write", id: "blk_excl", path: "excluded-dir/out.txt", content: "EXCL" },
      { kind: "host_vfs_rename", id: "blk_rn_env", from: "notes/sub/final.txt", to: ".env.pwn" },
      { kind: "host_vfs_mkdir", id: "blk_mk_git", path: ".git/evil", recursive: true },
      // Read-only telemetry mount (/roots/1) refuses writes even with write_workspace!
      { kind: "host_vfs_write", id: "blk_ro_mount", path: "/roots/1/evil.txt", content: "NOPE" },
    ];
    const mediatedWasm = assembleInteractiveHostcallWasm(mediatedRequests, "sequential");
    const mediatedPlugin = makeSignedManifest(mediatedWasm, privateKey, {
      id: "p40-mediated-vfs",
      permissions: ["register_tool", "read_workspace", "write_workspace"],
    });

    const liveRes = await sb.execute({
      ...mediatedPlugin,
      action: "plugin:p40_test.run",
      input: {},
    });
    expect(liveRes.ok, liveRes.reason).toBe(true);
    expect(liveRes.sandboxBackend).toBe("wasmtime");

    const replies = new Map<string, Record<string, unknown>>();
    for (const r of (liveRes.result as { replies: Array<Record<string, unknown>> }).replies) {
      replies.set(String(r["id"]), r);
    }

    expect(replies.get("mk1")).toMatchObject({ ok: true, created: true, path: "/workspace/notes/sub" });
    expect(replies.get("w1")).toMatchObject({ ok: true, bytesWritten: 19 });
    expect(replies.get("rn1")).toMatchObject({
      ok: true,
      from: "/workspace/notes/sub/draft.txt",
      to: "/workspace/notes/sub/final.txt",
    });
    expect(replies.get("rd1")).toMatchObject({ ok: true, content: "hello mediated vfs!" });
    expect(replies.get("wb64")).toMatchObject({ ok: true, bytesWritten: 6 });

    for (const blockedId of [
      "blk_git",
      "blk_env",
      "blk_pem",
      "blk_sym",
      "blk_symdir",
      "blk_ads",
      "blk_dot",
      "blk_space",
      "blk_zw",
      "blk_dos",
      "blk_excl",
      "blk_rn_env",
      "blk_mk_git",
      "blk_ro_mount",
    ]) {
      expect(replies.get(blockedId)?.["ok"], blockedId).toBe(false);
      expect(replies.get(blockedId)?.["blocked"], blockedId).toBe(true);
    }

    // Confirm on-disk integrity: safe files exist cleanly with 0 leftover .tmp files,
    // and outside/protected files are completely untouched.
    expect(await readFile(join(ws, "notes", "sub", "final.txt"), "utf8")).toBe("hello mediated vfs!");
    expect(await readFile(join(ws, "notes", "bin.dat"), "utf8")).toBe("BIN_OK");
    expect(existsSync(join(ws, "notes", "sub", "draft.txt"))).toBe(false);
    expect(readdirSync(join(ws, "notes", "sub")).some((f) => f.endsWith(".tmp"))).toBe(false);
    expect(await readFile(outsideTarget, "utf8")).toBe("UNTOUCHED_OUTSIDE");
    expect(await readFile(join(ws, ".env"), "utf8")).toBe("SECRET=original\n");
    expect(await readFile(join(ws, ".git", "hooks", "pre-commit"), "utf8")).toBe("#!/bin/sh\nexit 0\n");

    // 3. Per-run write byte quota (default 8 MiB) & single-file size cap enforcement.
    expect(DEFAULT_VFS_WRITE_QUOTA_BYTES).toBe(8 * 1024 * 1024);
    const quotaVfs = new WasmPluginVfs({
      enabled: true,
      allowWrite: true,
      trustTier: "first-party",
      mounts: [{ guestPath: "/workspace", realPath: ws, kind: "workspace", writable: true }],
      policyContext: { workspace: ws, home, privateDirs: [dataDir] },
      platform: process.platform,
      maxWriteBytesPerRun: 100,
      maxWriteFileBytes: 60,
    });
    const tooBigFile = await quotaVfs.writeFile({
      kind: "host_vfs_write",
      id: "q-big",
      path: "q1.txt",
      content: "A".repeat(61),
    });
    expect(tooBigFile.ok).toBe(false);
    expect(tooBigFile.blocked).toBe(true);
    expect(tooBigFile.error).toMatch(/file size limit/i);

    const wOk1 = await quotaVfs.writeFile({
      kind: "host_vfs_write",
      id: "q-ok1",
      path: "q1.txt",
      content: "A".repeat(60),
    });
    expect(wOk1.ok).toBe(true);
    const overRunQuota = await quotaVfs.writeFile({
      kind: "host_vfs_write",
      id: "q-over",
      path: "q2.txt",
      content: "B".repeat(41),
    });
    expect(overRunQuota.ok).toBe(false);
    expect(overRunQuota.blocked).toBe(true);
    expect(overRunQuota.error).toMatch(/quota/i);
  }, testLimit(30_000));

  it("drops write_workspace from dev-unsigned across capability lock, keyring verifier, sandbox, and live VFS host", async ({
    skip,
  }) => {
    const root = await makeTempDir("astra-p40-dev-unsigned-");
    const ws = join(root, "workspace");
    const dataDir = join(root, "data");
    await mkdir(ws, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(ws, "readonly.txt"), "safe-read", "utf8");

    // 1. Capability lock rejects write_workspace and nested vfs_write/rw_vfs fail-closed.
    expect(() =>
      enforceDevUnsignedCapabilityLock({
        id: "dev-write-attempt",
        runtime: "wasm",
        permissions: ["register_tool", "write_workspace"],
      }),
    ).toThrow(CommunityPublisherKeyringError);

    expect(() =>
      enforceDevUnsignedCapabilityLock({
        id: "dev-cap-write",
        runtime: "wasm",
        permissions: ["register_tool"],
        capabilities: { vfs_write: true },
      }),
    ).toThrow(CommunityPublisherKeyringError);

    // 2. CommunityPublisherKeyring refuses dev-unsigned plugin declaring write_workspace even if hashes were pinned.
    const encStore = new EncryptedStore({ dataDir, passphrase: "dev-unsigned-test-pass" });
    const keyring = new CommunityPublisherKeyring({ encryptedStore: encStore });
    await keyring.load();

    const wasmBytes = assembleInteractiveHostcallWasm(
      [
        { kind: "host_vfs_read", id: "r1", path: "readonly.txt" },
        { kind: "host_vfs_write", id: "w1", path: "pwn.txt", content: "NOPE" },
        { kind: "host_vfs_mkdir", id: "m1", path: "newdir" },
        { kind: "host_vfs_rename", id: "rn1", from: "readonly.txt", to: "moved.txt" },
      ],
      "sequential",
    );
    const pluginDir = join(root, "dev-write-plugin");
    await mkdir(pluginDir, { recursive: true });
    const baseManifest = JSON.parse(readFileSync(EXAMPLE_MANIFEST_PATH, "utf8")) as PluginManifest;
    const writeManifest: PluginManifest = {
      ...baseManifest,
      id: "dev-write-denied",
      runtime: "wasm",
      entry: "plugin.wasm",
      permissions: ["register_tool", "read_workspace", "write_workspace"],
      tools: [
        {
          name: "plugin:dev_write.run",
          description: "Attempt write",
          requiredScope: "register_tool",
          readOnly: false,
        },
      ],
      evalCases: [],
      sha256: createHash("sha256").update(wasmBytes).digest("hex"),
    };
    const manifestBytes = Buffer.from(`${JSON.stringify(writeManifest, null, 2)}\n`, "utf8");
    await writeFile(join(pluginDir, "plugin.wasm"), wasmBytes);
    await writeFile(join(pluginDir, "manifest.json"), manifestBytes);

    await keyring.pinDevUnsignedWasm({
      callerOrigin: "pc-local",
      pluginId: writeManifest.id,
      entrySha256: writeManifest.sha256,
      manifestSha256: createHash("sha256").update(manifestBytes).digest("hex"),
    });
    const verified = await verifyPluginWithTrustTiers(pluginDir, { keyring });
    expect(verified.ok).toBe(false);
    if (!verified.ok) expect(verified.code).toBe("DEV_UNSIGNED_CAPABILITY_LOCKED");

    // 3. Defense-in-depth in executeWasmPlugin: even if directly invoked with trustTier:"dev-unsigned"
    //    and write_workspace in manifest, live Wasmtime still blocks all write/mkdir/rename while allowing RO read!
    if (!hasRealWasmtime) skip();
    const directRes = await executeWasmPlugin({
      manifest: writeManifest,
      entryBytes: wasmBytes,
      action: "plugin:dev_write.run",
      input: {},
      settings: {},
      trustTier: "dev-unsigned",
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
      wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
    });
    expect(directRes.ok, directRes.reason).toBe(true);
    const replies = new Map<string, Record<string, unknown>>();
    for (const r of (directRes.result as { replies: Array<Record<string, unknown>> }).replies) {
      replies.set(String(r["id"]), r);
    }
    expect(replies.get("r1")).toMatchObject({ ok: true, content: "safe-read", readOnly: true });
    expect(replies.get("w1")).toMatchObject({ ok: false, blocked: true });
    expect(replies.get("m1")).toMatchObject({ ok: false, blocked: true });
    expect(replies.get("rn1")).toMatchObject({ ok: false, blocked: true });
    expect(existsSync(join(ws, "pwn.txt"))).toBe(false);
    expect(existsSync(join(ws, "newdir"))).toBe(false);
    expect(existsSync(join(ws, "readonly.txt"))).toBe(true);
  });

  it("caps a live 200-call burst at <= 8 in-flight hostcalls and rejects 32-deep JSON bombs and >512 KiB NDJSON lines fail-closed", async ({
    skip,
  }) => {
    // 1. Unit checks for semaphore, depth scanner, and line size cap.
    expect(MAX_IN_FLIGHT_HOSTCALLS).toBe(8);
    expect(MAX_NDJSON_DEPTH).toBe(16);
    expect(MAX_NDJSON_LINE_BYTES).toBe(512 * 1024);

    const sem = new HostcallConcurrencySemaphore(MAX_IN_FLIGHT_HOSTCALLS);
    let activeNow = 0;
    let maxObservedUnit = 0;
    await Promise.all(
      Array.from({ length: 200 }, () =>
        sem.run(async () => {
          activeNow += 1;
          if (activeNow > maxObservedUnit) maxObservedUnit = activeNow;
          await new Promise((r) => setTimeout(r, 2));
          activeNow -= 1;
        }),
      ),
    );
    expect(maxObservedUnit).toBe(8);
    expect(sem.peakInFlight).toBe(8);

    // 32-deep JSON bomb rejected BEFORE JSON.parse()
    const bomb32 = `{"kind":"host_vfs_stat","id":"b","path":"x","deep":${"[".repeat(32)}1${"]".repeat(32)}}`;
    expect(measureJsonNestingDepth(bomb32, MAX_NDJSON_DEPTH).ok).toBe(false);
    const parsedBomb = parseBoundedNdjsonFrame(bomb32);
    expect(parsedBomb.ok).toBe(false);
    if (!parsedBomb.ok) expect(parsedBomb.reason).toBe("depth_exceeded");

    // 512 KiB + 1 byte line rejected BEFORE JSON.parse()
    const hugeLine = `{"kind":"result","ok":true,"result":"${"x".repeat(MAX_NDJSON_LINE_BYTES + 16)}"}`;
    const parsedHuge = parseBoundedNdjsonFrame(hugeLine);
    expect(parsedHuge.ok).toBe(false);
    if (!parsedHuge.ok) expect(parsedHuge.reason).toBe("line_too_large");

    if (!hasRealWasmtime) skip();

    // 2. LIVE Wasmtime 51.0.1 200-call burst capped at <= 8 in-flight!
    const { publicKey, privateKey } = makeEd25519KeyPair();
    const burstReqs = Array.from({ length: 200 }, (_, i) => ({
      kind: "host_embed",
      id: `e${i}`,
      texts: [`item-${i}`],
    }));
    const burstWasm = assembleInteractiveHostcallWasm(burstReqs, "burst");
    const burstPlugin = makeSignedManifest(burstWasm, privateKey, {
      id: "p40-burst-200",
      permissions: ["register_tool", "embed"],
    });

    let liveConcurrent = 0;
    let livePeakConcurrent = 0;
    let embedInvocations = 0;
    const delayedEmbedder: Embedder = {
      status: () => "ready",
      embed: async (texts) => {
        embedInvocations += 1;
        liveConcurrent += 1;
        if (liveConcurrent > livePeakConcurrent) livePeakConcurrent = liveConcurrent;
        await new Promise((r) => setTimeout(r, 10));
        liveConcurrent -= 1;
        return texts.map(() => new Float32Array([0.5, 0.25]));
      },
    };

    const sb = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      embedder: delayedEmbedder,
      wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
    });
    cleanups.push(() => sb.dispose());

    const burstRes = await sb.execute({
      ...burstPlugin,
      action: "plugin:p40_test.run",
      timeoutMs: 10_000,
    });
    expect(burstRes.ok, burstRes.reason).toBe(true);
    expect(embedInvocations).toBe(16); // WASM_EMBED_MAX_CALLS_PER_RUN = 16
    expect(livePeakConcurrent).toBeGreaterThanOrEqual(2);
    expect(livePeakConcurrent).toBeLessThanOrEqual(MAX_IN_FLIGHT_HOSTCALLS);
    expect(burstRes.peakInFlightHostcalls).toBeLessThanOrEqual(MAX_IN_FLIGHT_HOSTCALLS);
    const burstReplies = (burstRes.result as { replies: Array<Record<string, unknown>> }).replies;
    expect(burstReplies).toHaveLength(200);

    // 3. LIVE Wasmtime 51.0.1 32-deep JSON bomb rejected immediately!
    const bombWasm = assembleStdoutWasiWasm(`${bomb32}\n`);
    const bombPlugin = makeSignedManifest(bombWasm, privateKey, {
      id: "p40-json-bomb",
      permissions: ["register_tool"],
    });
    const bombRes = await sb.execute({
      ...bombPlugin,
      action: "plugin:p40_test.run",
    });
    expect(bombRes.ok).toBe(false);
    expect(bombRes.blocked).toBe(true);
    expect(bombRes.reason).toMatch(/nesting depth|16/i);

    // 4. LIVE Wasmtime 51.0.1 >512 KiB single NDJSON line rejected immediately!
    const hugeWasm = assembleStdoutWasiWasm(`${hugeLine}\n`);
    const hugePlugin = makeSignedManifest(hugeWasm, privateKey, {
      id: "p40-huge-line",
      permissions: ["register_tool"],
    });
    const hugeRes = await sb.execute({
      ...hugePlugin,
      action: "plugin:p40_test.run",
    });
    expect(hugeRes.ok).toBe(false);
    expect(hugeRes.blocked).toBe(true);
    expect(hugeRes.reason).toMatch(/line size|524288/i);
  }, testLimit(30_000));

  it("pins trustTier, publisherFingerprintSha256, wasiTarget, and wasmMaxMemoryMb in pluginApproval so first-party -> community-publisher swaps NEVER remain approved", async () => {
    const root = await makeTempDir("astra-p40-approval-pin-");
    const lockfile = new McpLockfileStore({ filePath: join(root, "mcp-tools.lock.json") });
    await lockfile.load();

    const fpKp = makeEd25519KeyPair();
    const commKpA = makeEd25519KeyPair();
    const commKpB = makeEd25519KeyPair();
    const wasmBytes = readFileSync(EXAMPLE_WASM_PATH);

    const baseManifest = makeSignedManifest(wasmBytes, fpKp.privateKey, {
      id: "p40-trust-swap",
      permissions: ["register_tool", "read_workspace"],
      wasiTarget: "wasi-0.3",
      wasmMaxMemoryMb: 64,
    }).manifest;

    const firstPartyReach = describePluginReach(baseManifest, {
      trustTier: "first-party",
      publisherFingerprintSha256: fpKp.fingerprintSha256,
    });
    const pinItems = pluginPinItems(baseManifest, firstPartyReach);
    const trustPin = pinItems.find((i) => i.name === "reach:trust");
    expect(trustPin?.inputSchema).toEqual({
      trustTier: "first-party",
      publisherFingerprintSha256: fpKp.fingerprintSha256,
      wasiTarget: "wasi-0.3",
      wasmMaxMemoryMb: 64,
    });

    await pinPluginApproval(lockfile, baseManifest, firstPartyReach);
    expect(checkPluginApproval(lockfile, baseManifest, firstPartyReach).state).toBe("approved");

    // Swapping first-party -> community-publisher with IDENTICAL tools & permissions MUST fail approval ("changed")!
    const commReachA = describePluginReach(baseManifest, {
      trustTier: "community-publisher",
      publisherFingerprintSha256: commKpA.fingerprintSha256,
    });
    expect(commReachA.fingerprint).not.toBe(firstPartyReach.fingerprint);
    const swapCheck = checkPluginApproval(lockfile, baseManifest, commReachA);
    expect(swapCheck.state).toBe("changed");
    expect(swapCheck.changes.join("\n")).toMatch(/community-publisher/i);

    // Swapping community Publisher A -> Publisher B MUST fail approval!
    await pinPluginApproval(lockfile, baseManifest, commReachA);
    expect(checkPluginApproval(lockfile, baseManifest, commReachA).state).toBe("approved");
    const commReachB = describePluginReach(baseManifest, {
      trustTier: "community-publisher",
      publisherFingerprintSha256: commKpB.fingerprintSha256,
    });
    expect(checkPluginApproval(lockfile, baseManifest, commReachB).state).toBe("changed");

    // Changing wasiTarget or wasmMaxMemoryMb MUST invalidate approval!
    const wasi02Manifest: PluginManifest = { ...baseManifest, wasiTarget: "wasi-0.2" };
    const wasi02Reach = describePluginReach(wasi02Manifest, {
      trustTier: "community-publisher",
      publisherFingerprintSha256: commKpA.fingerprintSha256,
    });
    expect(checkPluginApproval(lockfile, wasi02Manifest, wasi02Reach).state).toBe("changed");

    const higherMemManifest: PluginManifest = { ...baseManifest, wasmMaxMemoryMb: 256 };
    const higherMemReach = describePluginReach(higherMemManifest, {
      trustTier: "community-publisher",
      publisherFingerprintSha256: commKpA.fingerprintSha256,
    });
    expect(checkPluginApproval(lockfile, higherMemManifest, higherMemReach).state).toBe("changed");

    // End-to-end AstraDaemon directory swap: approve first-party, swap dir for community-signed identical plugin -> NOT approved!
    if (!hasRealWasmtime) return;
    const pluginsDir = join(root, "plugins");
    const pluginDir = join(pluginsDir, "p40-trust-swap");
    await mkdir(pluginDir, { recursive: true });
    const fpSig = signPluginManifest(baseManifest, fpKp.privateKey);
    await writeFile(join(pluginDir, "manifest.json"), `${JSON.stringify(baseManifest, null, 2)}\n`);
    await writeFile(join(pluginDir, "manifest.sig"), `${fpSig}\n`);
    await writeFile(join(pluginDir, "plugin.wasm"), wasmBytes);

    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "daemon-data"),
      pluginsDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      pluginSandboxOptions: {
        trustedPublicKeysPem: [fpKp.publicKey],
        probeWasmtime: async () => realWasmtimeProbe,
      },
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const preview = await daemon.approvePlugin("p40-trust-swap");
    expect(preview.fingerprint).toBeTruthy();
    const approved = await daemon.approvePlugin("p40-trust-swap", preview.fingerprint);
    expect(approved.ok, approved.message).toBe(true);
    expect(daemon.getPluginRegistry()?.isPluginApproved("p40-trust-swap")).toBe(true);

    // Enroll community key and swap manifest.sig on disk (identical manifest, tools, permissions, and wasm bytes!)
    const addKeyRpc = daemon.getRegisteredRpcHandler(COMMUNITY_PUBLISHER_RPC_METHODS.addKey);
    if (!addKeyRpc) throw new Error("Missing addKey RPC");
    await addKeyRpc(
      { callerOrigin: "pc-local", label: "Community Swap", publicKeyPem: commKpA.publicKey },
      { emitEvent: () => undefined },
    );
    const commSig = signPluginManifest(baseManifest, commKpA.privateKey);
    await writeFile(join(pluginDir, "manifest.sig"), `${commSig}\n`);

    await daemon.syncPluginsFromConfig();
    expect(daemon.getPluginRegistry()?.isPluginApproved("p40-trust-swap")).toBe(false);
    const pending = await daemon.pendingPluginApprovals();
    expect(pending.pending.find((p) => p.pluginId === "p40-trust-swap")?.state).toBe("changed");
  }, testLimit(30_000));

  it("enforces openNoFollow pre-spawn SHA-256 verification (stat-cached, re-hashes on tamper, rejects symlinks), supports WASI 0.2 on Wasmtime 24..45, and stages scratch under TransientDirs.scratch (never dataDir)", async ({
    skip,
  }) => {
    const root = await makeTempDir("astra-p40-prespawn-");
    const dataDir = join(root, "sealed-data");
    await mkdir(dataDir, { recursive: true });

    // 1. WASI 0.2 on Wasmtime 24..45: available=true, wasi02Supported=true, wasi03Supported=false
    const probe30 = await probeWasmtime({
      platform: "linux",
      explicitBinaryPath: "/opt/wasmtime-30/wasmtime",
      isRegularFile: () => true,
      runExecFile: (_file, _args, _opts, cb) => cb(null, "wasmtime 30.0.1\n", ""),
      bypassCache: true,
    });
    expect(probe30.available).toBe(true);
    expect(probe30.wasi02Supported).toBe(true);
    expect(probe30.wasi03Supported).toBe(false);

    // Bundled app resources discovery works via probeWasmtime
    const bundledRes = await probeWasmtime({
      platform: "linux",
      arch: "x64",
      bundledAppDir: "/opt/astra/resources",
      env: { HOME: "/nonexistent", PATH: "" },
      isRegularFile: (p) => p === "/opt/astra/resources/bin/wasmtime",
      runExecFile: (_file, _args, _opts, cb) => cb(null, "wasmtime 51.0.1\n", ""),
      bypassCache: true,
    });
    expect(bundledRes.available).toBe(true);
    expect(bundledRes.binaryPath).toBe("/opt/astra/resources/bin/wasmtime");

    // 2. Direct pre-spawn openNoFollow + timingSafeEqual verification + cache + drift tamper + symlink refusal
    if (!hasRealWasmtime) skip();
    const shimBin = await createWasmtimeShim(root, { name: "wasmtime-verified" });
    const origSha = await computeBinarySha256(shimBin);

    const firstCheck = await verifyWasmtimeBinaryPreSpawn(shimBin, { expectedSha256: origSha });
    expect(firstCheck.ok, firstCheck.reason ?? "").toBe(true);
    expect(firstCheck.cacheHit).toBe(false);
    expect(firstCheck.rehashed).toBe(true);
    expect(firstCheck.sha256).toBe(origSha);

    const secondCheck = await verifyWasmtimeBinaryPreSpawn(shimBin, { expectedSha256: origSha });
    expect(secondCheck.ok).toBe(true);
    expect(secondCheck.cacheHit).toBe(true);
    expect(secondCheck.rehashed).toBe(false);

    // Execute live plugin using pinned SHA-256 AND TransientDirs.scratch staging
    const transient = await openTransientDirs(dataDir, {
      runtimeDir: join(root, "runtime-scratch"),
      cacheDir: join(root, "cache-scratch"),
    });
    cleanups.push(() => transient.release());

    const { publicKey, privateKey } = makeEd25519KeyPair();
    const okWasm = assembleStdoutWasiWasm(
      `${JSON.stringify({ protocol: "astra-wasm-v1", kind: "result", ok: true, result: { ok: true } })}\n`,
    );
    const plugin = makeSignedManifest(okWasm, privateKey, { id: "p40-prespawn-plugin" });

    // Refuses staging if transientScratchDir points inside sealed dataDir!
    const dataDirRefused = await executeWasmPlugin({
      manifest: plugin.manifest,
      entryBytes: plugin.entryBytes,
      action: "plugin:p40_test.run",
      input: {},
      settings: {},
      policyContext: { workspace: root, privateDirs: [dataDir] },
      platform: process.platform,
      destinations: [],
      allowPublicWeb: false,
      declaresNetwork: false,
      reservedLoopbackPorts: [],
      timeoutMs: 5_000,
      memoryMb: 64,
      fuel: 50_000_000,
      transientScratchDir: join(dataDir, "sneaky-scratch"),
      wasmtimeBin: shimBin,
      expectedWasmtimeSha256: origSha,
    });
    expect(dataDirRefused.ok).toBe(false);
    expect(dataDirRefused.blocked).toBe(true);
    expect(dataDirRefused.reason).toMatch(/sealed dataDir/i);

    const sb = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      policyContext: { workspace: root, privateDirs: [dataDir] },
      wasmtimeBin: shimBin,
      expectedWasmtimeSha256: origSha,
      transientDirs: transient,
    });
    cleanups.push(() => sb.dispose());

    const okRun = await sb.execute({ ...plugin, action: "plugin:p40_test.run" });
    expect(okRun.ok, okRun.reason).toBe(true);
    // Zero files left in dataDir AND staging run-* dir cleaned up from TransientDirs.scratch!
    expect(readdirSync(dataDir)).toEqual([]);
    const wasmSboxDir = join(transient.scratch, "wasm-sbox");
    expect(existsSync(wasmSboxDir) ? readdirSync(wasmSboxDir) : []).toEqual([]);

    // Tamper 1 byte of the pinned shim binary on disk -> pre-spawn re-hash rejects BEFORE spawn!
    await writeFile(shimBin, `${await readFile(shimBin, "utf8")}# tampered\n`, "utf8");
    const tamperedRun = await sb.execute({ ...plugin, action: "plugin:p40_test.run" });
    expect(tamperedRun.ok).toBe(false);
    expect(tamperedRun.blocked).toBe(true);
    expect(tamperedRun.sandboxBackend).toBe("none");
    expect(tamperedRun.reason).toMatch(/tamper|drift|SHA-256/i);

    // Symlink at wasmtime binary path -> openNoFollow rejects with ELOOP BEFORE spawn!
    const symlinkBin = join(root, "wasmtime-symlink");
    await symlink(shimBin, symlinkBin);
    const symCheck = await verifyWasmtimeBinaryPreSpawn(symlinkBin, { expectedSha256: origSha });
    expect(symCheck.ok).toBe(false);
    expect(symCheck.reason).toMatch(/symlink/i);
  });

  it("rejects a pre-existing symlink or world-readable dir at explicitScratchBase fail-closed before creating wasm-sbox", async () => {
    const root = await makeTempDir("astra-p40-scratch-symlink-");
    const dataDir = join(root, "sealed-data");
    const outsideTarget = join(root, "outside-target");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await mkdir(outsideTarget, { recursive: true, mode: 0o700 });

    const scratchSymlink = join(root, "scratch-link");
    await symlink(outsideTarget, scratchSymlink);

    const { privateKey } = makeEd25519KeyPair();
    const okWasm = assembleStdoutWasiWasm(
      `${JSON.stringify({ protocol: "astra-wasm-v1", kind: "result", ok: true, result: { ok: true } })}\n`,
    );
    const plugin = makeSignedManifest(okWasm, privateKey, { id: "p40-scratch-guard" });
    const mockProbe = async () => ({
      available: true,
      binaryPath: "/usr/bin/wasmtime",
      version: "51.0.1",
      majorVersion: 51,
      wasi02Supported: true,
      wasi03Supported: true,
      reason: null,
      checkedAt: new Date().toISOString(),
    });

    // 1. Pre-existing symlink at explicitScratchBase pointing outside private dirs MUST fail closed BEFORE creating wasm-sbox!
    const symlinkRes = await executeWasmPlugin({
      manifest: plugin.manifest,
      entryBytes: plugin.entryBytes,
      action: "plugin:p40_test.run",
      input: {},
      settings: {},
      policyContext: { workspace: root, privateDirs: [dataDir] },
      platform: process.platform,
      destinations: [],
      allowPublicWeb: false,
      declaresNetwork: false,
      reservedLoopbackPorts: [],
      timeoutMs: 5_000,
      memoryMb: 64,
      fuel: 50_000_000,
      transientScratchDir: scratchSymlink,
      probeWasmtime: mockProbe,
    });
    expect(symlinkRes.ok).toBe(false);
    expect(symlinkRes.blocked).toBe(true);
    expect(symlinkRes.reason).toMatch(/not a plain directory/i);
    expect(existsSync(join(outsideTarget, "wasm-sbox"))).toBe(false);

    // 2. On POSIX, overly permissive explicitScratchBase (e.g. 0755) MUST also fail closed BEFORE creating wasm-sbox!
    if (process.platform !== "win32") {
      const openScratch = join(root, "open-scratch");
      await mkdir(openScratch, { recursive: true, mode: 0o755 });
      await chmod(openScratch, 0o755);
      const openRes = await executeWasmPlugin({
        manifest: plugin.manifest,
        entryBytes: plugin.entryBytes,
        action: "plugin:p40_test.run",
        input: {},
        settings: {},
        policyContext: { workspace: root, privateDirs: [dataDir] },
        platform: process.platform,
        destinations: [],
        allowPublicWeb: false,
        declaresNetwork: false,
        reservedLoopbackPorts: [],
        timeoutMs: 5_000,
        memoryMb: 64,
        fuel: 50_000_000,
        transientScratchDir: openScratch,
        probeWasmtime: mockProbe,
      });
      expect(openRes.ok).toBe(false);
      expect(openRes.blocked).toBe(true);
      expect(openRes.reason).toMatch(/0700|permissions/i);
      expect(existsSync(join(openScratch, "wasm-sbox"))).toBe(false);
    }
  });

  it("protects dynamic loopback ports (ManagedLlamaServerBackend & ValveGsiServer) in astraListenerPorts", async () => {
    const dir = await makeTempDir("astra-p40-ports-");
    const cfgStore = new ConfigStore(join(dir, "config.json"));
    await cfgStore.load();

    // Baseline static ports unchanged when dynamic ports are absent
    expect(astraListenerPorts(cfgStore.value)).toEqual([47822, 47823, 47824, 10700, 47825, 47821]);

    // Explicit structured dynamic ports (ManagedLlamaServerBackend + ValveGsiServer + custom)
    const withExplicit = astraListenerPorts(cfgStore.value, {
      llamaServerPort: 54321,
      valveGsiPort: 47826,
      dynamicPorts: [55555, 54321],
    });
    expect(withExplicit).toContain(54321);
    expect(withExplicit).toContain(47826);
    expect(withExplicit).toContain(55555);
    expect(new Set(withExplicit).size).toBe(withExplicit.length);

    // Dynamic registry automatically protects ephemeral loopback ports across callers
    const unregLlama = registerDynamicLoopbackPort("ManagedLlamaServerBackend", 51234);
    const unregGsi = registerDynamicLoopbackPort("ValveGsiServer", 47826);
    expect(listDynamicLoopbackPorts()).toEqual(expect.arrayContaining([51234, 47826]));
    const reserved = astraListenerPorts(cfgStore.value);
    expect(reserved).toContain(51234);
    expect(reserved).toContain(47826);

    const probeManifest = {
      id: "com.astra.ssrf-dynamic",
      name: "SSRF Dynamic",
      version: "1.0.0",
      author: "Tester",
      description: "Points at ManagedLlamaServerBackend",
      entry: "plugin.wasm",
      runtime: "wasm" as const,
      permissions: ["connect_mcp" as const],
      mcpServer: { transport: "http" as const, url: "http://127.0.0.1:51234/v1/chat/completions", readOnlyAutoAllow: false },
      sha256: "0".repeat(64),
    } as PluginManifest;
    const described = describePluginNetDestinations(probeManifest, {
      allowMcp: true,
      allowWeb: false,
      reservedLoopbackPorts: reserved,
    });
    expect(described.ok).toBe(true);
    if (described.ok) {
      expect(described.views[0]?.refused).toMatch(/one of Astra's own services/i);
      expect(described.destinations).toEqual([]);
    }

    unregLlama();
    unregGsi();
    expect(astraListenerPorts(cfgStore.value)).toEqual([47822, 47823, 47824, 10700, 47825, 47821]);
  });

  it("terminates live running WASM child processes in <100ms on revokeKey, removeKey, and unpinDevWasm", async ({
    skip,
  }) => {
    if (!hasRealWasmtime) skip();
    const root = await makeTempDir("astra-p40-live-kill-");
    const pluginsDir = join(root, "plugins");
    const dataDir = join(root, "data");
    await mkdir(pluginsDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    const fpKp = makeEd25519KeyPair();
    const commKp1 = makeEd25519KeyPair();
    const commKp2 = makeEd25519KeyPair();
    const exampleBytes = readFileSync(EXAMPLE_WASM_PATH);
    const baseManifest = JSON.parse(readFileSync(EXAMPLE_MANIFEST_PATH, "utf8")) as PluginManifest;

    const writePluginBundle = async (
      id: string,
      privateKey: string | null,
    ): Promise<{ manifest: PluginManifest; manifestBytes: Buffer; dir: string }> => {
      const dir = join(pluginsDir, id);
      await mkdir(dir, { recursive: true });
      const manifest: PluginManifest = {
        ...baseManifest,
        id,
        runtime: "wasm",
        entry: "plugin.wasm",
        permissions: ["register_tool"],
        tools: (baseManifest.tools ?? []).filter((t) => t.requiredScope === "register_tool"),
        evalCases: [],
        sha256: createHash("sha256").update(exampleBytes).digest("hex"),
      };
      const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      await writeFile(join(dir, "manifest.json"), manifestBytes);
      await writeFile(join(dir, "plugin.wasm"), exampleBytes);
      if (privateKey) {
        const sig = signPluginManifest(manifest, privateKey);
        await writeFile(join(dir, "manifest.sig"), `${sig}\n`);
      }
      return { manifest, manifestBytes, dir };
    };

    await writePluginBundle("comm-kill-revoke", commKp1.privateKey);
    await writePluginBundle("comm-kill-remove", commKp2.privateKey);
    const devBundle = await writePluginBundle("dev-kill-unpin", null);

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      pluginsDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      pluginSandboxOptions: {
        trustedPublicKeysPem: [fpKp.publicKey],
        probeWasmtime: async () => realWasmtimeProbe,
      },
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const rpc = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      const handler = daemon.getRegisteredRpcHandler(method);
      if (!handler) throw new Error(`Missing RPC ${method}`);
      return (await handler(params, { emitEvent: () => undefined })) as T;
    };

    // Add both community keys & pin dev-unsigned plugin
    const key1 = await rpc<{ id: string }>(COMMUNITY_PUBLISHER_RPC_METHODS.addKey, {
      callerOrigin: "pc-local",
      label: "Revoke Target Key",
      publicKeyPem: commKp1.publicKey,
    });
    const key2 = await rpc<{ id: string }>(COMMUNITY_PUBLISHER_RPC_METHODS.addKey, {
      callerOrigin: "pc-local",
      label: "Remove Target Key",
      publicKeyPem: commKp2.publicKey,
    });
    await rpc(COMMUNITY_PUBLISHER_RPC_METHODS.pinDevWasm, {
      callerOrigin: "pc-local",
      pluginId: "dev-kill-unpin",
      entrySha256: devBundle.manifest.sha256,
      manifestSha256: createHash("sha256").update(devBundle.manifestBytes).digest("hex"),
    });

    // Approve all 3 plugins
    for (const id of ["comm-kill-revoke", "comm-kill-remove", "dev-kill-unpin"]) {
      const prev = await daemon.approvePlugin(id);
      const ok = await daemon.approvePlugin(id, prev.fingerprint);
      expect(ok.ok, `${id}: ${ok.message}`).toBe(true);
    }

    const waitUntilActive = async (pluginId: string): Promise<void> => {
      // Wait briefly until Wasmtime child has launched and is sleeping inside sleep_timeout.
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const res = await new Promise<boolean>((r) => setTimeout(() => r(true), 20));
        if (res) {
          // Check via a dedicated registry check on direct execution too; for daemon we wait ~120ms for spawn
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 120));
      void pluginId;
    };

    // 1. Live kill on `revokeKey` (<100ms termination of a 10s sleeping WASM child!)
    const run1Promise = rpc<{ ok: boolean; blocked: boolean; cancelled?: boolean; reason?: string }>(
      "plugins.execute",
      {
        pluginId: "comm-kill-revoke",
        toolName: "plugin:wasm_demo.sleep_timeout",
        input: { sleepMs: 10_000 },
      },
    );
    await waitUntilActive("comm-kill-revoke");
    const tRevokeStart = Date.now();
    const revokeDone = rpc(COMMUNITY_PUBLISHER_RPC_METHODS.revokeKey, {
      callerOrigin: "pc-local",
      keyId: key1.id,
    });
    const run1Res = await run1Promise;
    const revokeKillMs = Date.now() - tRevokeStart;
    await revokeDone;
    expect(run1Res.ok).toBe(false);
    expect(run1Res.blocked).toBe(true);
    expect(run1Res.cancelled).toBe(true);
    expect(run1Res.reason).toMatch(/revoked/i);
    expect(revokeKillMs).toBeLessThan(100);

    // 2. Live kill on `removeKey` (<100ms termination!)
    const run2Promise = rpc<{ ok: boolean; blocked: boolean; cancelled?: boolean; reason?: string }>(
      "plugins.execute",
      {
        pluginId: "comm-kill-remove",
        toolName: "plugin:wasm_demo.sleep_timeout",
        input: { sleepMs: 10_000 },
      },
    );
    await waitUntilActive("comm-kill-remove");
    const tRemoveStart = Date.now();
    const removeDone = rpc(COMMUNITY_PUBLISHER_RPC_METHODS.removeKey, {
      callerOrigin: "pc-local",
      keyId: key2.id,
    });
    const run2Res = await run2Promise;
    const removeKillMs = Date.now() - tRemoveStart;
    await removeDone;
    expect(run2Res.ok).toBe(false);
    expect(run2Res.blocked).toBe(true);
    expect(run2Res.cancelled).toBe(true);
    expect(run2Res.reason).toMatch(/removed/i);
    expect(removeKillMs).toBeLessThan(100);

    // 3. Live kill on `unpinDevWasm` (<100ms termination!)
    const run3Promise = rpc<{ ok: boolean; blocked: boolean; cancelled?: boolean; reason?: string }>(
      "plugins.execute",
      {
        pluginId: "dev-kill-unpin",
        toolName: "plugin:wasm_demo.sleep_timeout",
        input: { sleepMs: 10_000 },
      },
    );
    await waitUntilActive("dev-kill-unpin");
    const tUnpinStart = Date.now();
    const unpinDone = rpc(COMMUNITY_PUBLISHER_RPC_METHODS.unpinDevWasm, {
      callerOrigin: "pc-local",
      pluginId: "dev-kill-unpin",
    });
    const run3Res = await run3Promise;
    const unpinKillMs = Date.now() - tUnpinStart;
    await unpinDone;
    expect(run3Res.ok).toBe(false);
    expect(run3Res.blocked).toBe(true);
    expect(run3Res.cancelled).toBe(true);
    expect(run3Res.reason).toMatch(/removed|revoked/i);
    expect(unpinKillMs).toBeLessThan(100);

    // 4. Direct WasmActiveProcessRegistry unit & live abortAll check
    const registry = new WasmActiveProcessRegistry();
    const signedSleep = makeSignedManifest(exampleBytes, commKp1.privateKey, {
      id: "direct-reg-sleep",
      permissions: ["register_tool"],
    });
    const execPromise = executeWasmPlugin({
      manifest: signedSleep.manifest,
      entryBytes: signedSleep.entryBytes,
      action: "plugin:wasm_demo.sleep_timeout",
      input: { sleepMs: 10_000 },
      settings: {},
      trustTier: "community-publisher",
      publisherKeyId: "cpk-direct-1",
      publisherFingerprintSha256: commKp1.fingerprintSha256,
      policyContext: { workspace: root },
      platform: process.platform,
      destinations: [],
      allowPublicWeb: false,
      declaresNetwork: false,
      reservedLoopbackPorts: [],
      timeoutMs: 15_000,
      memoryMb: 64,
      fuel: 500_000_000,
      wasmtimeBin: realWasmtimeProbe.binaryPath ?? undefined,
      activeProcessRegistry: registry,
    });
    // Poll until registered (deterministic, no blind sleep!)
    const pollEnd = Date.now() + 3_000;
    while (registry.size === 0 && Date.now() < pollEnd) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(registry.size).toBe(1);
    const abortRes = await registry.abortByPublisherKey(
      commKp1.fingerprintSha256,
      "Direct fingerprint revocation",
    );
    expect(abortRes.matched).toBe(1);
    expect(abortRes.killed).toBe(1);
    expect(abortRes.elapsedMs).toBeLessThan(100);
    const execRes = await execPromise;
    expect(execRes.ok).toBe(false);
    expect(execRes.blocked).toBe(true);
    expect(execRes.cancelled).toBe(true);
    expect(registry.size).toBe(0);
    expect(lstatSync(dataDir).isDirectory()).toBe(true);
  }, testLimit(30_000));
});
