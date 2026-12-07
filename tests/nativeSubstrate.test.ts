import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlatformAdapter } from "../src/core/platform/adapter.ts";
import { LinuxPlatformAdapter } from "../src/core/platform/linux.ts";
import { MacOsPlatformAdapter } from "../src/core/platform/macos.ts";
import {
  buildSafeWinHandsPowerShellFallbackSpec,
  computeFileSha256,
  constantTimeTokenEqual,
  decodeBinaryAudioPcmPayload,
  decodeSingleNativeFrame,
  encodeBinaryAudioPcmPayload,
  encodeNativeFrame,
  MAX_FRAME_BYTES,
  NATIVE_HEADER_BYTES,
  NATIVE_PROTOCOL_VERSION,
  NativeFrameDecoder,
  NativeFrameFlags,
  NativeFrameType,
  NativeFramingError,
  NativePcmStreamFlags,
  NativeSubstrateSupervisor,
  PCM_HEADER_BYTES,
  resolveNativeDarwinHandsBinary,
  resolveNativeHelperBinary,
  scrubNativeHelperEnv,
  validateNativeBinaryPath,
  verifyNativeBinary,
  type NativeSpawnProcessFn,
} from "../src/core/platform/nativeSubstrate.ts";
import { WindowsPlatformAdapter } from "../src/core/platform/windows.ts";

const ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

async function makeTempDir(prefix = "astranavi-substrate-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function createFakeProcess(opts: {
  crashImmediately?: boolean;
  rejectAuth?: boolean;
  onSpawnInspect?: (args: readonly string[], env: NodeJS.ProcessEnv) => void;
} = {}) {
  const emitter = new EventEmitter() as EventEmitter & {
    pid: number;
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    stdio: [PassThrough, PassThrough, PassThrough, PassThrough];
    killed: boolean;
    exitCode: number | null;
    kill: () => boolean;
  };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const fd3 = new PassThrough();
  emitter.pid = 77_001;
  emitter.stdin = stdin;
  emitter.stdout = stdout;
  emitter.stderr = stderr;
  emitter.stdio = [stdin, stdout, stderr, fd3];
  emitter.killed = false;
  emitter.exitCode = null;
  emitter.kill = () => {
    if (!emitter.killed) {
      emitter.killed = true;
      emitter.exitCode = 1;
      queueMicrotask(() => emitter.emit("exit", 1, "SIGTERM"));
    }
    return true;
  };

  if (opts.crashImmediately) {
    queueMicrotask(() => {
      emitter.exitCode = 139;
      emitter.emit("exit", 139, null);
    });
    return emitter;
  }

  let fd3Token = "";
  fd3.on("data", (chunk: Buffer) => {
    fd3Token += chunk.toString("utf8");
  });

  const decoder = new NativeFrameDecoder();
  stdin.on("data", (chunk: Buffer) => {
    const frames = decoder.push(chunk);
    for (const frame of frames) {
      if (frame.type === NativeFrameType.HELLO) {
        if (opts.rejectAuth) {
          stdout.write(
            encodeNativeFrame({
              type: NativeFrameType.ERROR,
              payload: Buffer.from(
                JSON.stringify({ code: "AUTH_FAILED", message: "Bad token" }),
                "utf8",
              ),
            }),
          );
          queueMicrotask(() => {
            emitter.exitCode = 1;
            emitter.emit("exit", 1, null);
          });
          return;
        }
        const req = JSON.parse(frame.payload.toString("utf8")) as { token?: string; nonce?: string };
        const expected = fd3Token.trim();
        if (expected && !constantTimeTokenEqual(req.token ?? "", expected)) {
          stdout.write(
            encodeNativeFrame({
              type: NativeFrameType.ERROR,
              payload: Buffer.from(
                JSON.stringify({ code: "AUTH_FAILED", message: "Mismatch" }),
                "utf8",
              ),
            }),
          );
          return;
        }
        stdout.write(
          encodeNativeFrame({
            type: NativeFrameType.HELLO,
            payload: Buffer.from(
              JSON.stringify({
                ok: true,
                authenticated: true,
                backend: "fake-native",
                platform: "linux",
                version: "1.0.0",
                protocolVersion: 1,
                nonceEcho: req.nonce,
                capabilities: ["ping", "media_state"],
              }),
              "utf8",
            ),
          }),
        );
      } else if (frame.type === NativeFrameType.PING) {
        stdout.write(encodeNativeFrame({ type: NativeFrameType.PONG, payload: frame.payload }));
      } else if (frame.type === NativeFrameType.JSON_RPC_REQ) {
        const req = JSON.parse(frame.payload.toString("utf8")) as { id: string; method: string };
        if (req.method === "media_state") {
          stdout.write(
            encodeNativeFrame({
              type: NativeFrameType.JSON_RPC_RES,
              payload: Buffer.from(
                JSON.stringify({
                  id: req.id,
                  ok: true,
                  result: {
                    mediaPlaying: true,
                    players: [{ player: "Spotify", status: "Playing" }],
                    micActive: true,
                    micActiveClients: [{ pid: 999, app: "Discord", streamName: "Voice" }],
                    source: "mock-native",
                  },
                }),
                "utf8",
              ),
            }),
          );
        } else {
          stdout.write(
            encodeNativeFrame({
              type: NativeFrameType.JSON_RPC_RES,
              payload: Buffer.from(
                JSON.stringify({ id: req.id, ok: true, result: { echoed: req.method } }),
                "utf8",
              ),
            }),
          );
        }
      }
    }
  });

  return emitter;
}

describe("O-2b: Unified ANHF binary framing protocol & binary PCM payloads", () => {
  it("round-trips all frame types across arbitrary chunk boundaries and enforces fuzz bounds fail-closed", () => {
    const framesToSend = [
      { type: NativeFrameType.HELLO, flags: NativeFrameFlags.NONE, payload: Buffer.from('{"token":"abc"}') },
      { type: NativeFrameType.PING, flags: NativeFrameFlags.NONE, payload: Buffer.from("beat-1") },
      { type: NativeFrameType.PONG, flags: NativeFrameFlags.NONE, payload: Buffer.from("beat-1") },
      { type: NativeFrameType.JSON_RPC_REQ, flags: NativeFrameFlags.NONE, payload: Buffer.from('{"id":"1","method":"ping"}') },
      { type: NativeFrameType.JSON_RPC_RES, flags: NativeFrameFlags.PRIVACY_REDACTED, payload: Buffer.from('{"id":"1","ok":true}') },
      { type: NativeFrameType.EVENT, flags: NativeFrameFlags.NONE, payload: Buffer.from('{"event":"mic"}') },
      { type: NativeFrameType.ERROR, flags: NativeFrameFlags.END_OF_STREAM, payload: Buffer.from('{"code":"ERR"}') },
    ];

    const wire = Buffer.concat(framesToSend.map((f) => encodeNativeFrame(f)));
    // Feed 1-3 bytes at a time to test incremental framing
    const decoder = new NativeFrameDecoder();
    const out = [];
    for (let i = 0; i < wire.length; i += 3) {
      out.push(...decoder.push(wire.subarray(i, Math.min(wire.length, i + 3))));
    }
    expect(out).toHaveLength(framesToSend.length);
    for (let i = 0; i < framesToSend.length; i += 1) {
      const expected = framesToSend[i];
      expect(expected).toBeDefined();
      expect(out[i]?.version).toBe(NATIVE_PROTOCOL_VERSION);
      expect(out[i]?.type).toBe(expected?.type);
      expect(out[i]?.flags).toBe(expected?.flags);
      expect(expected ? out[i]?.payload.equals(expected.payload) : false).toBe(true);
    }

    // Bad magic fails closed immediately
    expect(() =>
      decodeSingleNativeFrame(Buffer.from([0x58, 0x58, 0x58, 0x58, 1, 6, 0, 0, 0, 0, 0, 0])),
    ).toThrow(NativeFramingError);

    // Unsupported version fails closed
    expect(() =>
      decodeSingleNativeFrame(Buffer.from([0x41, 0x4e, 0x48, 0x46, 9, 6, 0, 0, 0, 0, 0, 0])),
    ).toThrow(/version/i);

    // Unknown type fails closed
    expect(() =>
      decodeSingleNativeFrame(Buffer.from([0x41, 0x4e, 0x48, 0x46, 1, 0x55, 0, 0, 0, 0, 0, 0])),
    ).toThrow(/type/i);

    // Oversized payloadLen rejected from 12-byte header BEFORE allocating payload buffer!
    const hugeHeader = Buffer.alloc(NATIVE_HEADER_BYTES);
    hugeHeader.write("ANHF", 0, "ascii");
    hugeHeader.writeUInt8(1, 4);
    hugeHeader.writeUInt8(NativeFrameType.JSON_RPC_REQ, 5);
    hugeHeader.writeUInt16BE(0, 6);
    hugeHeader.writeUInt32BE(MAX_FRAME_BYTES + 1, 8);
    expect(() => decodeSingleNativeFrame(hugeHeader)).toThrow(/exceeds limit/i);

    // NativeFrameDecoder clears poisoned header state on framing error
    const errDecoder = new NativeFrameDecoder();
    expect(() => errDecoder.push(hugeHeader)).toThrow(/exceeds limit/i);
    expect(errDecoder.bufferedBytes()).toBe(0);
    const recovered = errDecoder.push(
      encodeNativeFrame({ type: NativeFrameType.PING, payload: Buffer.from("ok") }),
    );
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.payload.toString("utf8")).toBe("ok");

    // Deterministic fuzz over 64 mutated headers/frames
    let seed = 0x51a7f00d;
    const nextByte = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return (seed >>> 16) & 0xff;
    };
    for (let i = 0; i < 64; i += 1) {
      const len = 12 + (i % 32);
      const fuzz = Buffer.alloc(len);
      for (let j = 0; j < len; j += 1) fuzz[j] = nextByte();
      if (i % 2 === 0) fuzz.write("ANHF", 0, "ascii");
      try {
        decodeSingleNativeFrame(fuzz, 4096);
      } catch (err) {
        expect(err).toBeInstanceOf(NativeFramingError);
      }
    }
  });

  it("encodes and decodes BINARY_AUDIO_PCM raw binary frames without base64 JSON", () => {
    const pcmBytes = Buffer.from([0x00, 0x80, 0xff, 0x7f, 0x10, 0x00, 0xf0, 0xff]);
    const payload = encodeBinaryAudioPcmPayload({
      sampleRateHz: 16_000,
      channels: 1,
      bitsPerSample: 16,
      format: "pcm16le",
      streamFlags: NativePcmStreamFlags.LOOPBACK,
      pcm: pcmBytes,
    });
    expect(payload.byteLength).toBe(PCM_HEADER_BYTES + pcmBytes.byteLength);

    const frame = encodeNativeFrame({
      type: NativeFrameType.BINARY_AUDIO_PCM,
      payload,
    });
    const decodedFrame = decodeSingleNativeFrame(frame);
    expect(decodedFrame?.frame.type).toBe(NativeFrameType.BINARY_AUDIO_PCM);
    if (!decodedFrame) throw new Error("Expected decoded BINARY_AUDIO_PCM frame.");
    const decodedPcm = decodeBinaryAudioPcmPayload(decodedFrame.frame.payload);
    expect(decodedPcm.sampleRateHz).toBe(16_000);
    expect(decodedPcm.channels).toBe(1);
    expect(decodedPcm.bitsPerSample).toBe(16);
    expect(decodedPcm.format).toBe("pcm16le");
    expect(decodedPcm.pcm.equals(pcmBytes)).toBe(true);

    // Reject truncated PCM header
    expect(() => decodeBinaryAudioPcmPayload(Buffer.alloc(4))).toThrow(NativeFramingError);
  });
});

describe("O-2b: Security controls (constant-time auth, env scrubbing, path/symlink/SHA-256 verification)", () => {
  it("performs constant-time token comparison and scrubs LD_*/DYLD_* loader env variables", () => {
    const tokA = randomBytes(32).toString("hex");
    const tokB = `${tokA.slice(0, -1)}${tokA.endsWith("0") ? "1" : "0"}`;
    expect(constantTimeTokenEqual(tokA, tokA)).toBe(true);
    expect(constantTimeTokenEqual(tokA, tokB)).toBe(false);
    expect(constantTimeTokenEqual(tokA, "short")).toBe(false);
    expect(constantTimeTokenEqual("", "")).toBe(true);
    expect(constantTimeTokenEqual("", "x")).toBe(false);

    const scrubbed = scrubNativeHelperEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/home/user",
      DISPLAY: ":0",
      WAYLAND_DISPLAY: "wayland-0",
      LD_PRELOAD: "/tmp/evil.so",
      LD_LIBRARY_PATH: "/tmp/evil",
      LD_AUDIT: "/tmp/audit.so",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      DYLD_LIBRARY_PATH: "/tmp",
      DYLD_FRAMEWORK_PATH: "/tmp",
      GLIBC_TUNABLES: "glibc.malloc.check=1",
      NODE_OPTIONS: "--require /tmp/evil.js",
      ELECTRON_RUN_AS_NODE: "1",
      PYTHONSTARTUP: "/tmp/evil.py",
      ASTRA_HANDS_AUTH_TOKEN: tokA,
    });
    expect(scrubbed["PATH"]).toBe("/usr/bin:/bin");
    expect(scrubbed["DISPLAY"]).toBe(":0");
    expect(scrubbed["WAYLAND_DISPLAY"]).toBe("wayland-0");
    for (const badKey of [
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "LD_AUDIT",
      "DYLD_INSERT_LIBRARIES",
      "DYLD_LIBRARY_PATH",
      "DYLD_FRAMEWORK_PATH",
      "GLIBC_TUNABLES",
      "NODE_OPTIONS",
      "ELECTRON_RUN_AS_NODE",
      "PYTHONSTARTUP",
      "ASTRA_HANDS_AUTH_TOKEN",
    ]) {
      expect(scrubbed[badKey], badKey).toBeUndefined();
    }
  });

  it("rejects relative, UNC, traversal, symlink, world-writable, and SHA-256/signature mismatched binaries fail-closed", async () => {
    expect(validateNativeBinaryPath("hands/linux-hands", { checkDisk: false }).ok).toBe(false);
    expect(validateNativeBinaryPath("\\\\198.51.100.7\\share\\win-hands.exe", { platform: "win32", checkDisk: false }).ok).toBe(false);
    expect(validateNativeBinaryPath("//198.51.100.7/share/helper", { checkDisk: false }).ok).toBe(false);
    expect(validateNativeBinaryPath("/opt/astra/../evil/helper", { checkDisk: false }).ok).toBe(false);
    expect(validateNativeBinaryPath("/opt/astra/helper\x00evil", { checkDisk: false }).ok).toBe(false);
    expect(validateNativeBinaryPath("C:\\Program Files\\Astra\\win-hands.exe", { platform: "win32", checkDisk: false }).ok).toBe(true);

    const dir = await makeTempDir();
    const realBin = join(dir, "helper-bin");
    await writeFile(realBin, "#!/bin/sh\necho ok\n");
    await chmod(realBin, 0o755);

    const actualSha = await computeFileSha256(realBin);
    expect(actualSha).toMatch(/^[0-9a-f]{64}$/);

    // Valid path + matching SHA-256 + passing signature hook
    const okVerify = await verifyNativeBinary(realBin, {
      expectedSha256: actualSha,
      allowedRoots: [dir],
      verifySignature: async () => ({ ok: true, signer: "Astra Release Key" }),
    });
    expect(okVerify.ok).toBe(true);
    if (okVerify.ok) {
      expect(okVerify.sha256).toBe(actualSha);
      expect(okVerify.signer).toBe("Astra Release Key");
    }

    // Wrong SHA-256 fails closed
    const badSha = await verifyNativeBinary(realBin, {
      expectedSha256: "0".repeat(64),
    });
    expect(badSha.ok).toBe(false);
    if (!badSha.ok) expect(badSha.reason).toMatch(/SHA-256 mismatch/i);

    // Signature verifier failure fails closed
    const badSig = await verifyNativeBinary(realBin, {
      verifySignature: async () => ({ ok: false, reason: "Untrusted Authenticode signer" }),
    });
    expect(badSig.ok).toBe(false);
    if (!badSig.ok) expect(badSig.reason).toMatch(/Untrusted/i);

    // Symlink hijack on binary itself fails closed
    const linkBin = join(dir, "symlink-bin");
    await symlink(realBin, linkBin);
    const linkRes = validateNativeBinaryPath(linkBin);
    expect(linkRes.ok).toBe(false);
    if (!linkRes.ok) expect(linkRes.reason).toMatch(/symlink/i);

    // Symlink parent directory fails closed
    const realSub = join(dir, "real-sub");
    await mkdir(realSub);
    const subBin = join(realSub, "bin");
    await writeFile(subBin, "bin");
    await chmod(subBin, 0o755);
    const linkSub = join(dir, "link-sub");
    await symlink(realSub, linkSub);
    const parentLinkRes = validateNativeBinaryPath(join(linkSub, "bin"));
    expect(parentLinkRes.ok).toBe(false);

    // World-writable POSIX binary fails closed (Windows does not enforce POSIX mode bits)
    if (process.platform !== "win32") {
      const wwBin = join(dir, "world-writable");
      await writeFile(wwBin, "bin");
      await chmod(wwBin, 0o777);
      const wwRes = validateNativeBinaryPath(wwBin, { platform: "linux" });
      expect(wwRes.ok).toBe(false);
      if (!wwRes.ok) expect(wwRes.reason).toMatch(/world-writable/i);
    }

    // Outside allowedRoots fails closed
    const otherRoot = await makeTempDir();
    const rootRes = validateNativeBinaryPath(realBin, { allowedRoots: [otherRoot] });
    expect(rootRes.ok).toBe(false);
    if (!rootRes.ok) expect(rootRes.reason).toMatch(/outside allowed roots/i);
  });

  it("enforces static security guards on win-hands Program.cs, darwin-hands Swift package, and offline Rust Cargo.toml", () => {
    const winCs = readFileSync(join(ROOT, "hands", "win-hands-native", "Program.cs"), "utf8");
    expect(winCs).toContain("SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32)");
    expect(winCs).toContain("HardenDllSearchOrder()");
    expect(winCs).toContain("CryptographicOperations.FixedTimeEquals");
    expect(winCs).toContain("WinHandsJsonContext");
    expect(winCs).toContain("FrameBinaryAudioPcm");
    expect(winCs).toContain("UiaElementGetIntDelegate");
    expect(winCs).not.toMatch(/UseShellExecute\s*=\s*true/i);
    expect(winCs).not.toMatch(/\b(?:cmd\.exe|powershell|pwsh)\b/i);
    // CurrentIsPassword (slot 35) MUST be checked fail-closed BEFORE CurrentName (slot 23) inside QueryUiaFocusedElement
    const uiaFnStart = winCs.indexOf("QueryUiaFocusedElement(");
    const isPwIdx = winCs.indexOf("getIsPassword", uiaFnStart);
    const failClosedIdx = winCs.indexOf("hrPassword < 0", uiaFnStart);
    const getNameIdx = winCs.indexOf("getName", uiaFnStart);
    expect(uiaFnStart).toBeGreaterThan(-1);
    expect(isPwIdx).toBeGreaterThan(uiaFnStart);
    expect(failClosedIdx).toBeGreaterThan(isPwIdx);
    expect(failClosedIdx).toBeLessThan(getNameIdx);

    // Swift macOS helper package & security invariants
    const swiftPkg = readFileSync(join(ROOT, "hands", "darwin-hands-native", "Package.swift"), "utf8");
    const swiftMain = readFileSync(join(ROOT, "hands", "darwin-hands-native", "Sources", "DarwinHands", "main.swift"), "utf8");
    const swiftProbes = readFileSync(join(ROOT, "hands", "darwin-hands-native", "Sources", "DarwinHandsCore", "MacProbes.swift"), "utf8");
    const swiftSec = readFileSync(join(ROOT, "hands", "darwin-hands-native", "Sources", "DarwinHandsCore", "Security.swift"), "utf8");
    expect(swiftPkg).toContain('name: "darwin-hands"');
    expect(swiftMain).toContain("detectDangerousDyldEnv()");
    expect(swiftSec).toContain("DYLD_");
    expect(swiftSec).toContain("constantTimeEqual");
    expect(swiftSec).toContain("axsecuretextfield");
    expect(swiftProbes).toContain("#available(macOS 14.2, *)");
    expect(swiftProbes).toContain("CATapDescription");
    expect(swiftProbes).toContain("isSecureAxRole");
    expect(swiftProbes).toContain("CGWindowListCopyWindowInfo");
    expect(swiftProbes.indexOf("isSecureAxRole(role: role, subrole: subrole)")).toBeLessThan(
      swiftProbes.indexOf("kAXTitleAttribute"),
    );

    // Zero external Rust crates for --offline CI guarantee
    const cargoToml = readFileSync(join(ROOT, "hands", "linux-hands-native", "Cargo.toml"), "utf8");
    expect(cargoToml).toMatch(/\[dependencies\]\s*\n\s*\[profile\.release\]/);

    // Helper discovery handles darwin paths cleanly across host OS separators
    const expectedDarwinBin = join(
      resolve("/opt/astra"),
      "hands",
      "darwin-hands-native",
      ".build",
      "release",
      "darwin-hands",
    );
    expect(
      resolveNativeDarwinHandsBinary("/opt/astra", undefined, (p) =>
        p.replace(/\\/g, "/").endsWith("/.build/release/darwin-hands"),
      ),
    ).toBe(expectedDarwinBin);
  });
});

describe("O-2b: Crash watchdog, exponential backoff, restart budget & §3 PowerShell Base64 fallback", () => {
  it("applies exponential backoff, halts restarts at maxRestarts budget, and degrades cleanly via withFallback", async () => {
    const dir = await makeTempDir();
    const fakeBin = join(dir, "fake-native-hands");
    await writeFile(fakeBin, "#!/bin/sh\n");
    await chmod(fakeBin, 0o755);

    const hostPlatform: "linux" | "win32" | "darwin" =
      process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

    const sleeps: number[] = [];
    let clock = 10_000;
    let spawns = 0;
    const degradedReasons: string[] = [];

    const spawnProcess: NativeSpawnProcessFn = (_cmd, args, opts) => {
      spawns += 1;
      // Ensure loader injection vars are scrubbed and auth token never leaks to argv
      expect(opts.env["LD_PRELOAD"]).toBeUndefined();
      expect(opts.env["DYLD_INSERT_LIBRARIES"]).toBeUndefined();
      if (hostPlatform === "win32") {
        expect(args).toEqual(["serve"]);
        expect(opts.env["ASTRA_HANDS_AUTH_TOKEN"]).toMatch(/^[0-9a-f]{64}$/);
      } else {
        expect(args).toEqual(["serve", "--auth-fd", "3"]);
        expect(opts.env["ASTRA_HANDS_AUTH_TOKEN"]).toBeUndefined();
      }
      return createFakeProcess({ crashImmediately: true }) as never;
    };

    const supervisor = new NativeSubstrateSupervisor({
      platform: hostPlatform,
      binaryPath: fakeBin,
      maxRestarts: 3,
      initialBackoffMs: 100,
      maxBackoffMs: 1000,
      backoffFactor: 2,
      env: { PATH: "/usr/bin", LD_PRELOAD: "/evil.so", DYLD_INSERT_LIBRARIES: "/evil.dylib" },
      spawnProcess,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      onDegraded: (reason) => degradedReasons.push(reason),
    });

    // Crash #1 -> backoff 100ms
    await expect(supervisor.start()).rejects.toThrow(/exited unexpectedly/i);
    expect(supervisor.state()).toBe("backoff");
    expect(supervisor.diagnostics().backoffMs).toBe(100);

    // Crash #2 -> waits 100ms, then crashes -> backoff 200ms
    await expect(supervisor.start()).rejects.toThrow(/exited unexpectedly/i);
    expect(sleeps).toEqual([100]);
    expect(supervisor.state()).toBe("backoff");
    expect(supervisor.diagnostics().backoffMs).toBe(200);

    // Crash #3 -> waits 200ms, hits maxRestarts=3 -> degraded (NO runaway restart storm!)
    await expect(supervisor.start()).rejects.toThrow(/exited unexpectedly/i);
    expect(sleeps).toEqual([100, 200]);
    expect(supervisor.state()).toBe("degraded");
    expect(degradedReasons).toHaveLength(1);
    expect(spawns).toBe(3);

    // Further calls NEVER spawn again and cleanly fall back via §3 withFallback
    const fallbackRes = await supervisor.withFallback(
      (sup) => sup.queryMediaState(),
      async (reason) => ({
        mediaPlaying: false,
        players: [],
        micActive: false,
        micActiveClients: [],
        source: `fallback:${reason.slice(0, 12)}`,
      }),
    );
    expect(spawns).toBe(3);
    expect(fallbackRes.source).toBe("fallback");
    expect(fallbackRes.fallbackReason).toMatch(/max restart budget/i);
    expect(fallbackRes.value.source).toContain("fallback:");
    supervisor.dispose();
  });

  it("never spawns on SHA-256 mismatch and builds §3 Base64-safe PowerShell fallback for curly-quote paths", async () => {
    const dir = await makeTempDir();
    const fakeBin = join(dir, "tampered-bin");
    await writeFile(fakeBin, "tampered");
    await chmod(fakeBin, 0o755);

    const spawnSpy = vi.fn();
    const sup = new NativeSubstrateSupervisor({
      platform: process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux",
      binaryPath: fakeBin,
      expectedSha256: "f".repeat(64),
      spawnProcess: spawnSpy as never,
    });
    const res = await sup.withFallback(
      (s) => s.queryMediaState(),
      async () => ({
        mediaPlaying: false,
        players: [],
        micActive: false,
        micActiveClients: [],
        source: "win_hands.ps1",
      }),
    );
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(sup.state()).toBe("degraded");
    expect(res.source).toBe("fallback");
    expect(res.fallbackReason).toMatch(/SHA-256 mismatch/i);
    expect(res.value.source).toBe("win_hands.ps1");
    sup.dispose();

    // §3 PowerShell Base64 path safety: Unicode curly quotes \u2018/\u2019 & $() never appear raw in PS syntax
    const trickyPath = "C:\\Users\\O\u2019Brien\\$(calc)\\hands\\win_hands.ps1";
    const psSpec = buildSafeWinHandsPowerShellFallbackSpec(trickyPath, {
      SystemRoot: "C:\\Windows",
    });
    expect(psSpec.command).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(psSpec.args).toContain("-EncodedCommand");
    expect(psSpec.scriptSource).toContain("[System.Text.UTF8Encoding]::new($false)");
    expect(psSpec.scriptSource).toContain("FromBase64String");
    expect(psSpec.scriptSource).not.toContain("$(calc)");
    expect(psSpec.scriptSource).not.toContain("\u2019");
    expect(Buffer.from(psSpec.encodedPathBase64, "base64").toString("utf8")).toBe(trickyPath);

    // Refused UNC SystemRoot throws cleanly
    expect(() =>
      buildSafeWinHandsPowerShellFallbackSpec(trickyPath, {
        SystemRoot: "\\\\198.51.100.7\\share\\Windows",
      }),
    ).toThrow(/SystemRoot/i);

    // Wired WindowsPlatformAdapter & MacOsPlatformAdapter degrade cleanly when native helper is missing
    const winAdapter = new WindowsPlatformAdapter({
      scriptPath: join(dir, "win_hands.ps1"),
      runScript: async (verb) => (verb === "wasapi-streams" ? "[]" : '{"width":1920,"height":1080,"windows":[]}'),
      nativeSubstrate: { enabled: true, binaryPath: null },
    });
    expect(winAdapter.nativeSubstrate).toBeDefined();
    const winMedia = await winAdapter.nativeSubstrate?.queryMediaState();
    expect(winMedia?.source).toBe("fallback-win-ps1");
    winAdapter.dispose();

    const macAdapter = new MacOsPlatformAdapter({
      runCommand: async () => ({ stdout: "[]", stderr: "" }),
      nativeSubstrate: { enabled: true, binaryPath: null },
    });
    expect(macAdapter.nativeSubstrate).toBeDefined();
    const macMedia = await macAdapter.nativeSubstrate?.queryMediaState();
    expect(macMedia?.source).toBe("fallback-jxa");
    macAdapter.dispose();
  });

  it("binds a fresh ephemeral ASTRA_HANDS_AUTH_TOKEN on win32 without argv leaks or stale env reuse", async () => {
    const staleParentToken = "0".repeat(64);
    let capturedArgs: readonly string[] = [];
    let capturedEnv: NodeJS.ProcessEnv = {};

    const sup = new NativeSubstrateSupervisor({
      platform: "win32",
      binaryPath: "C:\\Program Files\\Astra\\win-hands.exe",
      checkDisk: false,
      env: {
        SystemRoot: "C:\\Windows",
        LD_PRELOAD: "/evil.so",
        ASTRA_HANDS_AUTH_TOKEN: staleParentToken,
      },
      spawnProcess: (_cmd, args, opts) => {
        capturedArgs = args;
        capturedEnv = opts.env;
        const proc = createFakeProcess();
        // Verify HELLO token matches the freshly generated ephemeral child env token!
        const expected = opts.env["ASTRA_HANDS_AUTH_TOKEN"] ?? "";
        proc.stdio[3].end(`${expected}\n`);
        return proc as never;
      },
    });

    const hello = await sup.start();
    expect(hello.authenticated).toBe(true);
    expect(capturedArgs).toEqual(["serve"]);
    expect(capturedEnv["LD_PRELOAD"]).toBeUndefined();
    expect(capturedEnv["ASTRA_HANDS_AUTH_TOKEN"]).toMatch(/^[0-9a-f]{64}$/);
    expect(capturedEnv["ASTRA_HANDS_AUTH_TOKEN"]).not.toBe(staleParentToken);
    sup.dispose();
  });
});

describe("O-2b: Live compiled Rust linux-hands binary stdio binary-framed RPC & auth integration", () => {
  it("authenticates over FD 3, rejects bad/missing auth fail-closed, round-trips RPCs & raw BINARY_AUDIO_PCM, and tears down cleanly", async () => {
    const linuxBin = resolveNativeHelperBinary("linux", ROOT);
    if (process.platform !== "linux" || !linuxBin || !existsSync(linuxBin)) {
      return;
    }

    // 1) Raw auth rejection test against the REAL compiled Rust binary:
    //    a) Request before HELLO -> UNAUTHENTICATED + non-zero exit
    const unauthExit = await new Promise<{ code: number | null; raw: Buffer }>((resolvePromise, reject) => {
      const child = spawn(linuxBin, ["serve", "--auth-fd", "3"], {
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      });
      const chunks: Buffer[] = [];
      child.stdout.on("data", (c: Buffer) => chunks.push(c));
      child.on("error", reject);
      child.on("close", (code) => resolvePromise({ code, raw: Buffer.concat(chunks) }));
      const fd3 = child.stdio[3] as NodeJS.WritableStream;
      fd3.end(`${randomBytes(32).toString("hex")}\n`);
      child.stdin.write(
        encodeNativeFrame({
          type: NativeFrameType.JSON_RPC_REQ,
          payload: Buffer.from(JSON.stringify({ id: "1", method: "ping" }), "utf8"),
        }),
      );
      child.stdin.end();
    });
    expect(unauthExit.code).toBe(1);
    const unauthFrame = decodeSingleNativeFrame(unauthExit.raw);
    expect(unauthFrame?.frame.type).toBe(NativeFrameType.ERROR);
    expect(unauthFrame?.frame.payload.toString("utf8")).toContain("UNAUTHENTICATED");

    //    b) Wrong 256-bit token in HELLO -> AUTH_FAILED + non-zero exit
    const badAuthExit = await new Promise<{ code: number | null; raw: Buffer }>((resolvePromise, reject) => {
      const child = spawn(linuxBin, ["serve", "--auth-fd", "3"], {
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      });
      const chunks: Buffer[] = [];
      child.stdout.on("data", (c: Buffer) => chunks.push(c));
      child.on("error", reject);
      child.on("close", (code) => resolvePromise({ code, raw: Buffer.concat(chunks) }));
      const fd3 = child.stdio[3] as NodeJS.WritableStream;
      fd3.end(`${"a".repeat(64)}\n`);
      child.stdin.write(
        encodeNativeFrame({
          type: NativeFrameType.HELLO,
          payload: Buffer.from(JSON.stringify({ token: "b".repeat(64), nonce: "n-bad" }), "utf8"),
        }),
      );
      child.stdin.end();
    });
    expect(badAuthExit.code).toBe(1);
    const badAuthFrame = decodeSingleNativeFrame(badAuthExit.raw);
    expect(badAuthFrame?.frame.type).toBe(NativeFrameType.ERROR);
    expect(badAuthFrame?.frame.payload.toString("utf8")).toContain("AUTH_FAILED");

    // 2) Full live NativeSubstrateSupervisor round-trip with pinned SHA-256 & scrubbed LD_* env!
    const expectedSha256 = await computeFileSha256(linuxBin);
    const supervisor = new NativeSubstrateSupervisor({
      platform: "linux",
      binaryPath: linuxBin,
      expectedSha256,
      allowedRoots: [ROOT],
      env: {
        ...process.env,
        LD_PRELOAD: "/tmp/nonexistent-injected.so",
        LD_LIBRARY_PATH: "/tmp/nonexistent",
        DYLD_INSERT_LIBRARIES: "/tmp/nonexistent.dylib",
      },
    });

    try {
      const hello = await supervisor.start();
      expect(hello.ok).toBe(true);
      expect(hello.authenticated).toBe(true);
      expect(hello.backend).toBe("linux-hands-native");
      expect(hello.platform).toBe("linux");
      expect(hello.capabilities).toContain("media_state");

      expect(supervisor.state()).toBe("ready");
      expect(supervisor.diagnostics().verifiedSha256).toBe(expectedSha256);
      expect(supervisor.diagnostics().activePid).toBeGreaterThan(0);

      // Binary PING / PONG keepalive
      const pong = await supervisor.ping();
      expect(pong.ok).toBe(true);

      // Capabilities RPC
      const caps = await supervisor.capabilities();
      expect(caps.framing).toBe("ANHF/1");
      expect(caps.binaryAudioPcm).toBe(true);
      expect(caps.cursorAndWindow).toBe(true);
      expect(caps.mediaState).toBe(true);

      // Privacy-safe cursor & active window probe (safe on headless CI too)
      const cw = await supervisor.queryCursorAndWindow();
      expect(typeof cw.cursor.x).toBe("number");
      expect(typeof cw.cursor.y).toBe("number");
      expect(typeof cw.titleRedacted).toBe("boolean");

      // Media / mic-in-use state probe (for call-hushing integration)
      const media = await supervisor.queryMediaState({ excludePids: [process.pid] });
      expect(typeof media.mediaPlaying).toBe("boolean");
      expect(typeof media.micActive).toBe("boolean");
      expect(Array.isArray(media.micActiveClients)).toBe(true);

      // Raw BINARY_AUDIO_PCM frame round-trip (ZERO base64 JSON!)
      const pcmChunk = await supervisor.requestAudioPcmChunk({ testToneFrames: 64 });
      expect(pcmChunk).not.toBeNull();
      expect(pcmChunk?.sampleRateHz).toBe(16_000);
      expect(pcmChunk?.channels).toBe(1);
      expect(pcmChunk?.bitsPerSample).toBe(16);
      expect(pcmChunk?.format).toBe("pcm16le");
      expect(pcmChunk?.pcm.byteLength).toBe(128);

      // Wired LinuxPlatformAdapter via createPlatformAdapter using the live Rust helper
      const linuxAdapter = createPlatformAdapter({
        platform: "linux",
        scriptDir: "/tmp/s",
        nativeSubstrate: supervisor,
      });
      expect(linuxAdapter).toBeInstanceOf(LinuxPlatformAdapter);
      const adapterMedia = await linuxAdapter.nativeSubstrate?.queryMediaState();
      expect(adapterMedia).not.toBeNull();
      expect(typeof adapterMedia?.micActive).toBe("boolean");
    } finally {
      await supervisor.shutdown();
    }
    expect(supervisor.state()).toBe("disposed");
    expect(supervisor.diagnostics().activePid).toBeNull();
  });
});
