import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clampMacOsCaptureChannels,
  clampMacOsCaptureRate,
  findExecutableOnMacOsPath,
  MACOS_CAPTURE_DEFAULT_CHANNELS,
  MACOS_CAPTURE_DEFAULT_RATE,
  MACOS_CAPTURE_MAX_CHANNELS,
  MACOS_CAPTURE_MAX_RATE,
  MACOS_CAPTURE_MIN_CHANNELS,
  MACOS_CAPTURE_MIN_RATE,
  MacOsPlatformAdapter,
  normalizeMacOsCaptureSource,
  resolveMacOsAudioCapturePlan,
} from "../src/core/platform/macos.ts";
import { ShipEars } from "../src/core/shipEars.ts";

const ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

async function makeTempDir(prefix = "astranavi-darwin-audio-"): Promise<string> {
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

function createMockAudioChild() {
  const emitter = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.kill = vi.fn(() => true);
  return emitter;
}

describe("Phase 3 Track 4b: macOS CoreAudio spawnCapture parity in macos.ts", () => {
  it("clamps sample rate [8000..48000], channels [1..2], and normalizes/validates sources", () => {
    expect(clampMacOsCaptureRate(undefined)).toBe(MACOS_CAPTURE_DEFAULT_RATE);
    expect(clampMacOsCaptureRate(Number.NaN)).toBe(MACOS_CAPTURE_DEFAULT_RATE);
    expect(clampMacOsCaptureRate(Number.POSITIVE_INFINITY)).toBe(MACOS_CAPTURE_DEFAULT_RATE);
    expect(clampMacOsCaptureRate(1000)).toBe(MACOS_CAPTURE_MIN_RATE);
    expect(clampMacOsCaptureRate(0)).toBe(MACOS_CAPTURE_MIN_RATE);
    expect(clampMacOsCaptureRate(-44100)).toBe(MACOS_CAPTURE_MIN_RATE);
    expect(clampMacOsCaptureRate(96000)).toBe(MACOS_CAPTURE_MAX_RATE);
    expect(clampMacOsCaptureRate(44100.4)).toBe(44100);

    expect(clampMacOsCaptureChannels(undefined)).toBe(MACOS_CAPTURE_DEFAULT_CHANNELS);
    expect(clampMacOsCaptureChannels(Number.NaN)).toBe(MACOS_CAPTURE_DEFAULT_CHANNELS);
    expect(clampMacOsCaptureChannels(0)).toBe(MACOS_CAPTURE_MIN_CHANNELS);
    expect(clampMacOsCaptureChannels(-2)).toBe(MACOS_CAPTURE_MIN_CHANNELS);
    expect(clampMacOsCaptureChannels(6)).toBe(MACOS_CAPTURE_MAX_CHANNELS);
    expect(clampMacOsCaptureChannels(2)).toBe(2);

    // System / loopback aliases (including Linux ShipEars default @DEFAULT_MONITOR@)
    expect(normalizeMacOsCaptureSource(undefined)).toBe("system");
    expect(normalizeMacOsCaptureSource("")).toBe("system");
    expect(normalizeMacOsCaptureSource("@DEFAULT_MONITOR@")).toBe("system");
    expect(normalizeMacOsCaptureSource("system")).toBe("system");
    expect(normalizeMacOsCaptureSource("loopback")).toBe("system");
    expect(normalizeMacOsCaptureSource("default")).toBe("system");

    // Mic aliases
    expect(normalizeMacOsCaptureSource("mic")).toBe("mic");
    expect(normalizeMacOsCaptureSource("microphone")).toBe("mic");
    expect(normalizeMacOsCaptureSource("input")).toBe("mic");
    expect(normalizeMacOsCaptureSource("@DEFAULT_SOURCE@")).toBe("mic");

    // Injection & unknown source rejection
    expect(() => normalizeMacOsCaptureSource("--source=mic")).toThrow(/flag-like/i);
    expect(() => normalizeMacOsCaptureSource("mic\n--evil")).toThrow(/control characters/i);
    expect(() => normalizeMacOsCaptureSource("parec")).toThrow(/Unsupported macOS audio capture source/i);
  });

  it("prefers validated native darwin-hands binary, clamps args, and scrubs DYLD_*/LD_* env", async () => {
    const dir = await makeTempDir();
    const fakeDarwinBin = join(dir, "darwin-hands");
    await writeFile(fakeDarwinBin, "#!/bin/sh\nexit 0\n");
    await chmod(fakeDarwinBin, 0o755);

    const poisonedEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/Users/tester",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      DYLD_LIBRARY_PATH: "/tmp/evil-lib",
      DYLD_FRAMEWORK_PATH: "/tmp/evil-fw",
      DYLD_FALLBACK_LIBRARY_PATH: "/tmp/evil-fb",
      LD_PRELOAD: "/tmp/evil.so",
      ASTRA_HANDS_AUTH_TOKEN: "a".repeat(64),
      NODE_OPTIONS: "--require /tmp/evil.js",
      ELECTRON_RUN_AS_NODE: "1",
    };

    const plan = resolveMacOsAudioCapturePlan(
      "mic",
      { rate: 96_000, channels: 8 },
      {
        darwinHandsBinaryPath: fakeDarwinBin,
        env: poisonedEnv,
        allowedBinaryRoots: [dir],
      },
    );

    expect(plan.backend).toBe("darwin-hands");
    expect(plan.command).toContain("darwin-hands");
    expect(plan.command).not.toContain("parec");
    expect(plan.args).toEqual([
      "capture-audio",
      "--rate",
      "48000",
      "--channels",
      "2",
      "--source",
      "mic",
    ]);
    expect(plan.rate).toBe(48_000);
    expect(plan.channels).toBe(2);
    expect(plan.format).toBe("s16le");
    expect(plan.env["PATH"]).toBe("/usr/bin:/bin");
    expect(plan.env["HOME"]).toBe("/Users/tester");
    for (const key of [
      "DYLD_INSERT_LIBRARIES",
      "DYLD_LIBRARY_PATH",
      "DYLD_FRAMEWORK_PATH",
      "DYLD_FALLBACK_LIBRARY_PATH",
      "LD_PRELOAD",
      "ASTRA_HANDS_AUTH_TOKEN",
      "NODE_OPTIONS",
      "ELECTRON_RUN_AS_NODE",
    ]) {
      expect(plan.env[key], key).toBeUndefined();
    }

    // Explicit f32le format flag for system audio
    const sysPlan = resolveMacOsAudioCapturePlan(
      "@DEFAULT_MONITOR@",
      { rate: 4000, channels: 0, format: "f32le" },
      {
        darwinHandsBinaryPath: fakeDarwinBin,
        env: poisonedEnv,
        allowedBinaryRoots: [dir],
      },
    );
    expect(sysPlan.backend).toBe("darwin-hands");
    expect(sysPlan.args).toEqual([
      "capture-audio",
      "--rate",
      "8000",
      "--channels",
      "1",
      "--source",
      "system",
      "--format",
      "f32le",
      "--exclude-pid",
      String(process.pid),
    ]);
  });

  it("rejects symlinked, world-writable, relative, and out-of-root darwin-hands binaries fail-closed", async () => {
    const dir = await makeTempDir();
    const otherDir = await makeTempDir();
    const realBin = join(dir, "darwin-hands");
    await writeFile(realBin, "#!/bin/sh\nexit 0\n");
    await chmod(realBin, 0o755);

    const symlinkBin = join(dir, "darwin-hands-link");
    await symlink(realBin, symlinkBin);

    const noFallbacks = {
      env: { PATH: "" },
      resolvePathExecutable: () => null,
    };

    // Symlink rejected
    expect(() =>
      resolveMacOsAudioCapturePlan("mic", undefined, {
        ...noFallbacks,
        darwinHandsBinaryPath: symlinkBin,
      }),
    ).toThrow(/symlink/i);

    // Relative path rejected
    expect(() =>
      resolveMacOsAudioCapturePlan("mic", undefined, {
        ...noFallbacks,
        darwinHandsBinaryPath: "./hands/darwin-hands-native/.build/release/darwin-hands",
      }),
    ).toThrow(/must be absolute/i);

    // Traversal rejected
    expect(() =>
      resolveMacOsAudioCapturePlan("mic", undefined, {
        ...noFallbacks,
        darwinHandsBinaryPath: `${dir}/../evil/darwin-hands`,
      }),
    ).toThrow(/traversal/i);

    // Outside allowedBinaryRoots rejected
    expect(() =>
      resolveMacOsAudioCapturePlan("mic", undefined, {
        ...noFallbacks,
        darwinHandsBinaryPath: realBin,
        allowedBinaryRoots: [otherDir],
      }),
    ).toThrow(/outside allowed roots/i);

    // World-writable rejected on POSIX
    if (process.platform !== "win32") {
      const wwBin = join(dir, "darwin-hands-ww");
      await writeFile(wwBin, "#!/bin/sh\nexit 0\n");
      await chmod(wwBin, 0o777);
      expect(() =>
        resolveMacOsAudioCapturePlan("mic", undefined, {
          ...noFallbacks,
          darwinHandsBinaryPath: wwBin,
        }),
      ).toThrow(/world-writable/i);
    }
  });

  it("follows strict fallback ordering (rec -> sox -> ffmpeg avfoundation), scrubs DYLD_*, never calls parec, and errors cleanly if none installed", () => {
    const envWithDyld: NodeJS.ProcessEnv = {
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin",
      DYLD_INSERT_LIBRARIES: "/tmp/pwn.dylib",
      DYLD_LIBRARY_PATH: "/tmp/pwn",
    };

    // 1) All three available -> chooses `rec` first
    const recPlan = resolveMacOsAudioCapturePlan(
      "mic",
      { rate: 16_000, channels: 1 },
      {
        darwinHandsBinaryPath: null,
        env: envWithDyld,
        resolvePathExecutable: (name) => `/opt/homebrew/bin/${name}`,
      },
    );
    expect(recPlan.backend).toBe("rec");
    expect(recPlan.command).toBe("/opt/homebrew/bin/rec");
    expect(recPlan.args).toEqual([
      "-q",
      "-t",
      "raw",
      "-b",
      "16",
      "-e",
      "signed-integer",
      "-L",
      "-r",
      "16000",
      "-c",
      "1",
      "-",
    ]);
    expect(recPlan.env["DYLD_INSERT_LIBRARIES"]).toBeUndefined();
    expect(recPlan.env["DYLD_LIBRARY_PATH"]).toBeUndefined();

    // 2) `rec` absent, `sox` + `ffmpeg` available -> chooses `sox`
    const soxPlan = resolveMacOsAudioCapturePlan(
      "system",
      { rate: 24_000, channels: 2, format: "f32le" },
      {
        darwinHandsBinaryPath: null,
        env: envWithDyld,
        resolvePathExecutable: (name) => (name === "rec" ? null : `/opt/homebrew/bin/${name}`),
      },
    );
    expect(soxPlan.backend).toBe("sox");
    expect(soxPlan.command).toBe("/opt/homebrew/bin/sox");
    expect(soxPlan.args).toEqual([
      "-q",
      "-d",
      "-t",
      "raw",
      "-b",
      "32",
      "-e",
      "floating-point",
      "-L",
      "-r",
      "24000",
      "-c",
      "2",
      "-",
    ]);

    // 3) Only `ffmpeg` available -> chooses `ffmpeg -f avfoundation`
    const ffmpegPlan = resolveMacOsAudioCapturePlan(
      "mic",
      { rate: 16_000, channels: 1, avfoundationInput: "0" },
      {
        darwinHandsBinaryPath: null,
        env: envWithDyld,
        resolvePathExecutable: (name) => (name === "ffmpeg" ? "/opt/homebrew/bin/ffmpeg" : null),
      },
    );
    expect(ffmpegPlan.backend).toBe("ffmpeg");
    expect(ffmpegPlan.command).toBe("/opt/homebrew/bin/ffmpeg");
    expect(ffmpegPlan.args).toEqual([
      "-nostdin",
      "-loglevel",
      "error",
      "-f",
      "avfoundation",
      "-i",
      ":0",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-f",
      "s16le",
      "pipe:1",
    ]);
    expect(ffmpegPlan.env["DYLD_INSERT_LIBRARIES"]).toBeUndefined();

    // Flag-like avfoundationInput rejected
    expect(() =>
      resolveMacOsAudioCapturePlan(
        "mic",
        { avfoundationInput: "-evil" },
        {
          darwinHandsBinaryPath: null,
          env: envWithDyld,
          resolvePathExecutable: (name) => (name === "ffmpeg" ? "/opt/homebrew/bin/ffmpeg" : null),
        },
      ),
    ).toThrow(/Invalid AVFoundation/i);

    // 4) None available -> clear actionable error, NEVER invokes parec
    const queriedNames: string[] = [];
    expect(() =>
      resolveMacOsAudioCapturePlan("system", undefined, {
        darwinHandsBinaryPath: null,
        env: envWithDyld,
        resolvePathExecutable: (name) => {
          queriedNames.push(name);
          return null;
        },
      }),
    ).toThrow(/darwin-hands.*rec.*sox.*ffmpeg/i);
    expect(queriedNames).toEqual(["rec", "sox", "ffmpeg"]);
    expect(queriedNames).not.toContain("parec");

    // findExecutableOnMacOsPath ignores relative PATH entries (e.g. "." or "../bin")
    const found = findExecutableOnMacOsPath(
      "rec",
      { PATH: ".:relative/dir:/opt/homebrew/bin" },
      (p) => p === "./rec" || p === "relative/dir/rec" || p === "/opt/homebrew/bin/rec",
    );
    expect(found).toBe("/opt/homebrew/bin/rec");
  });

  it("wires MacOsPlatformAdapter.audioLoopback.spawnCapture with ShipEars without ever invoking Linux parec", async () => {
    const dir = await makeTempDir();
    const binDir = join(dir, "hands", "darwin-hands-native", "bin");
    await mkdir(binDir, { recursive: true });
    const fakeDarwinBin = join(binDir, "darwin-hands");
    await writeFile(fakeDarwinBin, "#!/bin/sh\nexit 0\n");
    await chmod(fakeDarwinBin, 0o755);

    const spawned: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const adapter = new MacOsPlatformAdapter({
      appRoot: dir,
      env: {
        PATH: "/usr/bin:/bin",
        DYLD_INSERT_LIBRARIES: "/tmp/injected.dylib",
        DYLD_LIBRARY_PATH: "/tmp/injected",
      },
      spawnCommand: (cmd, args, opts) => {
        spawned.push({ cmd, args, env: opts?.env });
        return createMockAudioChild() as never;
      },
    });

    expect(await adapter.audioLoopback.isAvailable()).toBe(true);

    // Direct adapter spawnCapture call
    const proc = adapter.audioLoopback.spawnCapture("mic", { rate: 16_000, channels: 1 });
    expect(proc).toBeDefined();
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.cmd).toContain("darwin-hands");
    expect(spawned[0]?.cmd).not.toContain("parec");
    expect(spawned[0]?.args).toEqual([
      "capture-audio",
      "--rate",
      "16000",
      "--channels",
      "1",
      "--source",
      "mic",
    ]);
    expect(spawned[0]?.env?.["DYLD_INSERT_LIBRARIES"]).toBeUndefined();
    expect(spawned[0]?.env?.["DYLD_LIBRARY_PATH"]).toBeUndefined();

    // ShipEars integration: previously fell back to Linux `parec` ENOENT when spawnCapture was undefined!
    const ears = new ShipEars({ adapter });
    ears.start();
    expect(spawned).toHaveLength(2);
    expect(spawned[1]?.cmd).toContain("darwin-hands");
    expect(spawned[1]?.cmd).not.toContain("parec");
    expect(spawned[1]?.args).toEqual([
      "capture-audio",
      "--rate",
      "16000",
      "--channels",
      "1",
      "--source",
      "system",
      "--exclude-pid",
      String(process.pid),
    ]);
    ears.stop();

    // When no recorder exists on macOS, ShipEars reports actionable CoreAudio message, NEVER parec ENOENT
    const problems: string[] = [];
    const noRecorderAdapter = new MacOsPlatformAdapter({
      darwinHandsBinaryPath: null,
      env: { PATH: "" },
      resolvePathExecutable: () => null,
      runCommand: async () => ({ stdout: "{}", stderr: "" }),
    });
    expect(await noRecorderAdapter.audioLoopback.isAvailable()).toBe(false);
    const noRecEars = new ShipEars({
      adapter: noRecorderAdapter,
      onProblem: (msg) => problems.push(msg),
    });
    noRecEars.start();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/macOS CoreAudio capture is unavailable/i);
    expect(problems[0]).not.toMatch(/parec/i);
    noRecEars.stop();
  });
});

describe("Phase 3 Track 4b: Swift 6 & macOS 15 CoreAudio contract checks on hands/darwin-hands-native", () => {
  const pkgPath = join(ROOT, "hands", "darwin-hands-native", "Package.swift");
  const mainPath = join(ROOT, "hands", "darwin-hands-native", "Sources", "DarwinHands", "main.swift");
  const coreAudioPath = join(
    ROOT,
    "hands",
    "darwin-hands-native",
    "Sources",
    "DarwinHandsCore",
    "CoreAudioCapture.swift",
  );
  const probesPath = join(
    ROOT,
    "hands",
    "darwin-hands-native",
    "Sources",
    "DarwinHandsCore",
    "MacProbes.swift",
  );
  const serverPath = join(
    ROOT,
    "hands",
    "darwin-hands-native",
    "Sources",
    "DarwinHandsCore",
    "Server.swift",
  );
  const testsPath = join(
    ROOT,
    "hands",
    "darwin-hands-native",
    "Tests",
    "DarwinHandsTests",
    "DarwinHandsTests.swift",
  );

  it("links CoreAudio, AudioToolbox, and AVFoundation in Package.swift and enforces DYLD_* guard before capture-audio", () => {
    const pkg = readFileSync(pkgPath, "utf8");
    expect(pkg).toContain("// swift-tools-version: 5.9");
    expect(pkg).toContain(".macOS(.v13)");
    expect(pkg).toContain('name: "darwin-hands"');
    expect(pkg).toContain('.linkedFramework("CoreAudio"');
    expect(pkg).toContain('.linkedFramework("AudioToolbox"');
    expect(pkg).toContain('.linkedFramework("AVFoundation"');

    const mainSwift = readFileSync(mainPath, "utf8");
    const dyldIdx = mainSwift.indexOf("detectDangerousDyldEnv()");
    const captureIdx = mainSwift.indexOf('case "capture-audio":');
    const infoIdx = mainSwift.indexOf('case "audio-capture-info":');
    expect(dyldIdx).toBeGreaterThan(-1);
    expect(captureIdx).toBeGreaterThan(dyldIdx);
    expect(infoIdx).toBeGreaterThan(dyldIdx);
    expect(mainSwift).toContain("exit(78)");
    expect(mainSwift).toContain("AudioCaptureConfig.parseCLIArgs");
    expect(mainSwift).toContain("CoreAudioCaptureBackend.runCaptureLoop");
    expect(mainSwift).toContain('case "ping":');
    expect(mainSwift).toContain('case "version", "--version", "-V":');
  });

  it("implements guarded AudioQueue + macOS 14.2+ CATapDescription / Process Tap capture with Swift 6 Sendable safety", () => {
    const swift = readFileSync(coreAudioPath, "utf8");

    // Platform & framework guards
    expect(swift).toContain("#if os(macOS)");
    expect(swift).toContain("#if canImport(CoreAudio)");
    expect(swift).toContain("#if canImport(AudioToolbox)");
    expect(swift).toContain("#if canImport(AVFoundation)");
    expect(swift).toContain("@available(macOS 14.2, *)");
    expect(swift).toContain("if #available(macOS 14.2, *)");

    // Real AudioQueue input capture APIs
    expect(swift).toContain("AudioQueueNewInput(");
    expect(swift).toContain("AudioQueueAllocateBuffer(");
    expect(swift).toContain("AudioQueueEnqueueBuffer(");
    expect(swift).toContain("AudioQueueStart(");
    expect(swift).toContain("AudioQueueStop(");
    expect(swift).toContain("AudioQueueDispose(");
    expect(swift).toContain("inUserData: UnsafeMutableRawPointer?");

    // Real CoreAudio Process Tap + Aggregate Device wiring
    expect(swift).toContain("CATapDescription(stereoGlobalTapButExcludeProcesses:");
    expect(swift).toContain("AudioHardwareCreateProcessTap(");
    expect(swift).toContain("AudioHardwareDestroyProcessTap(");
    expect(swift).toContain("AudioHardwareCreateAggregateDevice(");
    expect(swift).toContain("AudioHardwareDestroyAggregateDevice(");
    expect(swift).toContain("AudioDeviceCreateIOProcIDWithBlock(");
    expect(swift).toContain("AudioDeviceStart(");
    expect(swift).toContain("AudioDeviceStop(");
    expect(swift).toContain("AudioDeviceDestroyIOProcID(");
    expect(swift).toContain("kAudioTapPropertyFormat");
    expect(swift).toContain("kAudioAggregateDeviceTapListKey");
    expect(swift).toContain("kAudioSubTapUIDKey");
    expect(swift).toContain("kAudioAggregateDeviceTapAutoStartKey");
    expect(swift).toContain("kAudioHardwarePropertyDefaultInputDevice");
    expect(swift).toContain("kAudioDevicePropertyNominalSampleRate");
    expect(swift).toContain("AVCaptureDevice.authorizationStatus(for: .audio)");

    // Signal handling & Swift 6 concurrency hygiene
    expect(swift).toContain("DispatchSource.makeSignalSource(signal: SIGTERM");
    expect(swift).toContain("DispatchSource.makeSignalSource(signal: SIGINT");
    expect(swift).toContain("_ = signal(SIGPIPE, SIG_IGN)");
    expect(swift).toContain("@unchecked Sendable");
    expect(swift).toContain("NSLock()");
    expect(swift).toContain("withoutEscapingSlashes");

    // Pure Swift testable helpers & validation bounds
    expect(swift).toContain("minSampleRateHz: Int = 8_000");
    expect(swift).toContain("maxSampleRateHz: Int = 48_000");
    expect(swift).toContain("minChannels: Int = 1");
    expect(swift).toContain("maxChannels: Int = 2");
    expect(swift).toContain("float32ToInt16Sample");
    expect(swift).toContain("downmixInterleavedToMono");
    expect(swift).toContain("ProcessTapAggregateConfig");
  });

  it("removes all ProcessTapScaffoldStatus stub dead ends and wires real status RPCs without escaped JSON slashes", () => {
    const allSwiftSources = [mainPath, coreAudioPath, probesPath, serverPath, testsPath].map((p) =>
      readFileSync(p, "utf8"),
    );
    for (const src of allSwiftSources) {
      expect(src).not.toContain("ProcessTapScaffoldStatus");
      expect(src).not.toContain("processTapScaffoldStatus");
    }

    const probes = readFileSync(probesPath, "utf8");
    expect(probes).toContain("func processTapStatus() -> ProcessTapCapabilityStatus");
    expect(probes).toContain("func audioCaptureInfo() -> AudioCaptureCapabilitiesPayload");
    expect(probes).toContain("#available(macOS 14.2, *)");
    expect(probes).toContain("CATapDescription");

    const server = readFileSync(serverPath, "utf8");
    expect(server).toContain("withoutEscapingSlashes");
    expect(server).toContain('"audio_capture_info", "audio-capture-info"');
    expect(server).toContain('"process_tap_status", "process-tap-status"');
    expect(server).toContain("MacProbes.audioCaptureInfo()");
    expect(server).toContain("MacProbes.processTapStatus()");

    const swiftTests = readFileSync(testsPath, "utf8");
    expect(swiftTests).toContain("testAudioCaptureCliArgParsingAndBoundsValidation");
    expect(swiftTests).toContain("testAudioPcmConverterFloat32ToInt16AndClamping");
    expect(swiftTests).toContain("testAudioPcmConverterDownmixChannelAdaptationAndResampling");
    expect(swiftTests).toContain("testProcessTapAggregateConfigBuilderAndUnescapedJson");
    expect(swiftTests).toContain("testServerAudioCaptureInfoAndProcessTapStatusRpcs");
  });
});
