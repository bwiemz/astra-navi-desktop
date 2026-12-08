import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  buildManagedLlamaServerArgs,
  clearLlamaServerCapabilityCache,
  estimateManagedLlamaResourceFootprint,
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
  probeLlamaServerCapabilities,
  resolveDefaultCacheRamMb,
} from "../src/core/llamaServerBackend.ts";
import { buildLlamaCpp10Args } from "../src/core/models.ts";
import { WindowsPlatformAdapter } from "../src/core/platform/windows.ts";
import {
  LEGACY_PROACTIVE_RULES_FILE,
  PROACTIVE_RULES_SEALED_FILE,
  ProactiveTuningEngine,
} from "../src/core/proactiveTuning.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  inspectProfileBackup,
  isPatternStateFile,
  PROFILE_STATE_FILES,
} from "../src/core/profileBackup.ts";
import { GIB, MIB, ResourceGovernor } from "../src/core/resourceGovernor.ts";
import {
  convertPhysicalWindowRectToDip,
  WindowPerchController,
} from "../src/main/windowPerching.ts";
import type { PerchDisplay, PerchRect } from "../src/shared/windowPerching.ts";
import { SEALED_FILES, SEALED_NAME } from "./helpers/zpDataDir.ts";

const ROOT = resolve(import.meta.dirname, "..");
const HOST_LLAMA_SERVER = "/usr/local/lib/ollama/llama-server";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  clearLlamaServerCapabilityCache();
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

function makeFakeWinWorkerProcess(
  onRequest: (req: { id: string; verb: string; payload: Record<string, unknown> }) => string,
): ChildProcess {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    exitCode: number | null;
    kill: () => boolean;
  };
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.exitCode = null;
  proc.kill = () => {
    proc.killed = true;
    proc.exitCode = 0;
    return true;
  };
  let buf = "";
  proc.stdin.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const req = JSON.parse(line) as { id: string; verb: string; payload: Record<string, unknown> };
      const data = onRequest(req);
      proc.stdout.write(`${JSON.stringify({ id: req.id, ok: true, data })}\n`);
    }
  });
  return proc as unknown as ChildProcess;
}

class FakeLlamaChildProcess extends EventEmitter {
  readonly stderr = new EventEmitter() as EventEmitter & { setEncoding(enc: string): void };
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor() {
    super();
    this.stderr.setEncoding = () => undefined;
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode === null && this.signalCode === null) {
      this.signalCode = signal;
      this.emit("exit", null, signal);
      this.emit("close", null, signal);
    }
    return true;
  }
}

describe("Phase 4.0 H-4: Native Windows UIA, WASAPI, Mixed-DPI Perching, llama-server & Sealed Proactive Tuning", () => {
  describe("1. Windows Native COM UIA routing & packaged abilities()", () => {
    it("routes controls, press, and fill directly to win-hands.exe and advertises controls: true in packaged builds without win_hands.ps1", async () => {
      const dir = await makeTempDir("astra-p40-winuia-");
      const fakeExe = join(dir, "win-hands.exe");
      const missingScript = join(dir, "win_hands.ps1");
      await writeFile(fakeExe, "MZ", "utf8");

      const spawnedCmds: string[] = [];
      const seenVerbs: string[] = [];
      const adapter = new WindowsPlatformAdapter({
        scriptPath: missingScript,
        nativeBinaryPath: fakeExe,
        env: {}, // Even with no SystemRoot / PowerShell, native win-hands.exe works standalone!
        spawnProcess: (cmd) => {
          spawnedCmds.push(cmd);
          return makeFakeWinWorkerProcess((req) => {
            seenVerbs.push(req.verb);
            if (req.verb === "controls") {
              return JSON.stringify([
                { n: 1, kind: "button", name: "Launch", rect: { x: 10, y: 20, width: 100, height: 32 } },
                { n: 2, kind: "edit", name: "Query", value: "hello" },
              ]);
            }
            if (req.verb === "press") {
              return JSON.stringify({ kind: "button", name: "Launch" });
            }
            if (req.verb === "fill") {
              return JSON.stringify({ field: "Query", now: String(req.payload["text"] ?? "") });
            }
            return "true";
          });
        },
      });

      try {
        expect(adapter.activeWorkerKind()).toBe("native");
        expect(await adapter.abilities()).toEqual({
          controls: true,
          controlsProblem: "",
          input: true,
        });

        const controls = await adapter.accessibilityTree.controls({ pid: 42, title: "Editor" });
        expect(controls.controls).toHaveLength(2);
        expect(controls.controls[0]?.name).toBe("Launch");

        const pressed = await adapter.accessibilityTree.press(
          { pid: 42, title: "Editor" },
          { name: "Launch" },
        );
        expect(pressed).toEqual({ kind: "button", name: "Launch" });

        const filled = await adapter.accessibilityTree.fill(
          { pid: 42, title: "Editor" },
          { name: "Query" },
          "native COM UIA",
        );
        expect(filled).toEqual({ field: "Query", now: "native COM UIA" });

        // All three UIA verbs ran through the single native win-hands.exe worker (zero PowerShell!).
        expect(seenVerbs).toEqual(["controls", "press", "fill"]);
        expect(spawnedCmds).toEqual([fakeExe]);
      } finally {
        adapter.dispose();
      }
    });

    it("falls back to PowerShell worker ONLY when win-hands.exe is absent and win_hands.ps1 exists", async () => {
      const dir = await makeTempDir("astra-p40-winps-");
      const psScript = join(dir, "win_hands.ps1");
      await writeFile(psScript, "# fallback script", "utf8");

      const spawnedCmds: string[] = [];
      const adapter = new WindowsPlatformAdapter({
        scriptPath: psScript,
        env: { SystemRoot: "C:\\Windows" },
        spawnProcess: (cmd) => {
          spawnedCmds.push(cmd);
          return makeFakeWinWorkerProcess((req) => {
            if (req.verb === "controls") return JSON.stringify([{ n: 1, kind: "button", name: "OK" }]);
            if (req.verb === "press") return JSON.stringify({ kind: "button", name: "OK" });
            return JSON.stringify({ field: "Name", now: "Alice" });
          });
        },
      });

      try {
        expect(adapter.activeWorkerKind()).toBe("powershell");
        expect(await adapter.abilities()).toEqual({
          controls: true,
          controlsProblem: "",
          input: true,
        });
        await adapter.accessibilityTree.controls({ pid: 7, title: "Fallback" });
        await adapter.accessibilityTree.press({ pid: 7, title: "Fallback" }, { name: "OK" });
        await adapter.accessibilityTree.fill({ pid: 7, title: "Fallback" }, { name: "Name" }, "Alice");
        expect(spawnedCmds).toEqual(["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"]);
      } finally {
        adapter.dispose();
      }
    });
  });

  describe("2. HandleWasapiStreams() real WASAPI COM session enumeration", () => {
    it("replaces Process.GetProcesses/MainWindowTitle with CollectActiveWasapiSessions while keeping AOT/security invariants intact", async () => {
      const programCs = readFileSync(
        join(ROOT, "hands", "win-hands-native", "Program.cs"),
        "utf8",
      );

      // No MainWindowTitle / Process.GetProcesses spoofing anywhere in Program.cs
      expect(programCs).not.toContain("Process.GetProcesses()");
      expect(programCs).not.toContain("MainWindowTitle");

      // HandleWasapiStreams activates IMMDeviceEnumerator and delegates to CollectActiveWasapiSessions(AudioFlowRender)
      const start = programCs.indexOf("private static string HandleWasapiStreams()");
      expect(start).toBeGreaterThan(-1);
      const body = programCs.slice(start, start + 1500);
      expect(body).toContain("EnsureComInitialized();");
      expect(body).toContain("CoCreateInstance(in ClsidMmDeviceEnumerator");
      expect(body).toContain("CollectActiveWasapiSessions(enumerator, AudioFlowRender");
      expect(body).toContain("ReleaseComObject(enumerator);");
      expect(body).toContain("WinHandsJsonContext.Default.AudioStreamResultArray");

      // Preserves zero-unsafe, DLL search-order hardening, ANHF, and UiaBridge dispatch
      expect(programCs).not.toMatch(/\bunsafe\s*\{/);
      expect(programCs).toContain("SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32)");
      expect(programCs).toContain('"ANHF"u8');
      expect(programCs).toContain('"controls" => HandleControls(payload)');
      expect(programCs).toContain('"wasapi-streams" => HandleWasapiStreams()');

      // WindowsPlatformAdapter.audioLoopback.listStreams() parses AudioStreamResult[] cleanly
      const adapter = new WindowsPlatformAdapter({
        scriptPath: "/unused/win_hands.ps1",
        runScript: async (verb) =>
          verb === "wasapi-streams"
            ? JSON.stringify([
                { id: "4242", app: "Spotify", mediaName: "Spotify" },
                { id: "9001", app: "Discord", mediaName: "Voice Channel" },
              ])
            : "true",
      });
      const streams = await adapter.audioLoopback.listStreams();
      expect(streams).toEqual([
        { id: "4242", app: "Spotify", mediaName: "Spotify" },
        { id: "9001", app: "Discord", mediaName: "Voice Channel" },
      ]);
      adapter.dispose();
    });
  });

  describe("3. Mixed-DPI Win32 Window Perching via screen.screenToDipRect", () => {
    const DISPLAY_4K_150: PerchDisplay = {
      id: "4K-150",
      workArea: { x: 0, y: 0, width: 2560, height: 1400 },
      bounds: { x: 0, y: 0, width: 2560, height: 1440 },
      scaleFactor: 1.5,
      primary: true,
    };
    const DISPLAY_1080P_100_RIGHT: PerchDisplay = {
      id: "1080P-100",
      workArea: { x: 2560, y: 0, width: 1920, height: 1040 },
      bounds: { x: 2560, y: 0, width: 1920, height: 1080 },
      scaleFactor: 1.0,
      primary: false,
    };

    it("uses screen.screenToDipRect(mainWindow, physicalRect) on win32 so 4K@150% + 1080p@100% aligns accurately", async () => {
      // Physical GetWindowRect on the 1080p@100% secondary monitor to the right of a 4K@150% primary:
      // Monitor 1 physical x: 0..3840 (DIP 0..2560); Monitor 2 physical x: 3840..5760 (DIP 2560..4480).
      // A window 200px inside Monitor 2 is at physical x=4040, y=500 -> true Electron DIP x=2760, y=500!
      const physicalOn1080p: PerchRect = { x: 4040, y: 500, width: 1200, height: 600 };
      const fakeMainWindow = { id: 1, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
      const seenCalls: Array<{ win: unknown; rect: PerchRect }> = [];

      const mixedDpiConverter = (win: Electron.BrowserWindow | null, rect: PerchRect): PerchRect => {
        seenCalls.push({ win, rect });
        if (rect.x >= 3840) {
          // On 1080p@100% monitor: shift physical origin 3840 -> DIP origin 2560, scale 1.0.
          return {
            x: 2560 + (rect.x - 3840),
            y: rect.y,
            width: rect.width,
            height: rect.height,
          };
        }
        return {
          x: Math.round(rect.x / 1.5),
          y: Math.round(rect.y / 1.5),
          width: Math.round(rect.width / 1.5),
          height: Math.round(rect.height / 1.5),
        };
      };

      const direct = convertPhysicalWindowRectToDip(physicalOn1080p, {
        sourceIsPhysicalPixels: true,
        dpiScale: 1,
        displays: [DISPLAY_4K_150, DISPLAY_1080P_100_RIGHT],
        platform: "win32",
        getMainWindow: () => fakeMainWindow,
        screenToDipRect: mixedDpiConverter,
      });
      expect(direct.usedScreenToDipRect).toBe(true);
      expect(direct.dipRect).toEqual({ x: 2760, y: 500, width: 1200, height: 600 });
      expect(seenCalls[0]?.win).toBe(fakeMainWindow);

      // End-to-end WindowPerchController on win32 perches accurately on the 1080p@100% display
      let nowMs = 5_000;
      let stageBounds: PerchRect = { x: 2260, y: 960, width: 280, height: 430 };
      const controller = new WindowPerchController({
        backend: "electron-bounds",
        sourceIsPhysicalPixels: true,
        platform: "win32",
        getMainWindow: () => fakeMainWindow,
        screenToDipRect: mixedDpiConverter,
        getLayout: async () => ({
          width: 5760,
          height: 2160,
          windows: [
            {
              id: "win-1080p",
              app: "code",
              title: "Editor",
              pid: 1234,
              active: true,
              minimized: false,
              fullScreen: false,
              dialog: false,
              dpiScale: 1,
              ...physicalOn1080p,
            },
          ],
        }),
        getDisplays: () => [DISPLAY_4K_150, DISPLAY_1080P_100_RIGHT],
        getCursorPoint: () => ({ x: 50, y: 50 }),
        getStageBounds: () => ({ ...stageBounds }),
        setStageBounds: (rect) => {
          stageBounds = { ...rect };
        },
        ownPid: 9999,
        now: () => nowMs,
      });

      try {
        controller.syncGate({ enabled: true });
        await controller.pollLayoutOnce();
        for (let i = 0; i < 40; i += 1) {
          nowMs += 33;
          controller.stepNow(nowMs);
        }
        const tel = controller.getTelemetry();
        expect(tel.state).toBe("perched");
        expect(tel.displayId).toBe("1080P-100");
        expect(tel.activeWindowRect).toEqual({ x: 2760, y: 500, width: 1200, height: 600 });
        // Stage must sit inside Monitor 2's DIP workArea [2560..4480] and above window's y=500 title bar
        expect(stageBounds.x).toBeGreaterThanOrEqual(2760);
        expect(stageBounds.x + stageBounds.width).toBeLessThanOrEqual(2760 + 1200 - 148 + 1);
        expect(stageBounds.y).toBe(500 - 430 + 32);
      } finally {
        await controller.dispose();
      }
    });

    it("falls back to pure normalizeWindowRectToDip on non-win32 or when screen.screenToDipRect is unavailable", () => {
      const rect: PerchRect = { x: 600, y: 900, width: 1800, height: 1200 };
      const x11 = convertPhysicalWindowRectToDip(rect, {
        sourceIsPhysicalPixels: true,
        dpiScale: 1.5,
        displays: [DISPLAY_4K_150],
        platform: "linux",
        screenToDipRect: () => {
          throw new Error("must not call screenToDipRect on linux");
        },
      });
      expect(x11.usedScreenToDipRect).toBe(false);
      expect(x11.dipRect).toEqual({ x: 400, y: 600, width: 1200, height: 800 });

      const winNoElectron = convertPhysicalWindowRectToDip(rect, {
        sourceIsPhysicalPixels: true,
        dpiScale: 1.5,
        displays: [DISPLAY_4K_150],
        platform: "win32",
      });
      expect(winNoElectron.usedScreenToDipRect).toBe(false);
      expect(winNoElectron.dipRect).toEqual({ x: 400, y: 600, width: 1200, height: 800 });
    });
  });

  describe("4. ManagedLlamaServerBackend & models.ts (§3 max_tokens, --help probe, --cache-ram, resource slot)", () => {
    it("scales --cache-ram by host RAM (16/32/64 GiB), respects explicit overrides, and never emits invalid --moe-cache-size", () => {
      expect(resolveDefaultCacheRamMb(16 * GIB)).toBe(1024);
      expect(resolveDefaultCacheRamMb(8 * GIB)).toBe(1024);
      expect(resolveDefaultCacheRamMb(32 * GIB)).toBe(2048);
      expect(resolveDefaultCacheRamMb(24 * GIB)).toBe(2048);
      expect(resolveDefaultCacheRamMb(64 * GIB)).toBe(4096);

      // buildLlamaCpp10Args MUST NOT emit hardcoded invalid --moe-cache-size
      const rawArgs = buildLlamaCpp10Args({
        modelPath: "/models/Qwen3.5-35B-A3B-Q4_K_M.gguf",
        contextSize: 16_384,
        moeCacheSizeMb: 4096,
        moeCacheCpuShare: 0.5,
      });
      expect(rawArgs).not.toContain("--moe-cache-size");
      expect(rawArgs).not.toContain("--moe-cache-mib");
      expect(rawArgs).not.toContain("--moe-cache-cpu-share");

      // Emits --moe-cache-mib ONLY when --help probe advertises it
      const probedWithMoe = parseLlamaServerHelpOutput(
        "  -cram, --cache-ram N\n  --moe-cache-mib N\n  --moe-cache-cpu-share F\n",
      );
      expect(probedWithMoe.moeCacheSizeFlag).toBe("--moe-cache-mib");
      expect(probedWithMoe.supportsMoeCacheCpuShare).toBe(true);
      expect(probedWithMoe.supportsCacheRam).toBe(true);

      const args16 = buildManagedLlamaServerArgs({
        config: {
          enabled: true,
          modelPath: "/models/Qwen3.5-35B-A3B-Q4_K_M.gguf",
          moeCacheSizeMb: 2048,
          moeCacheCpuShare: 0.6,
        },
        port: 18090,
        apiKey: "tok",
        hostRamBytes: 16 * GIB,
        capabilities: probedWithMoe,
      });
      expect(args16.cacheRamMb).toBe(1024);
      expect(args16.args[args16.args.indexOf("--cache-ram") + 1]).toBe("1024");
      expect(args16.args[args16.args.indexOf("--moe-cache-mib") + 1]).toBe("2048");
      expect(args16.args[args16.args.indexOf("--moe-cache-cpu-share") + 1]).toBe("0.60");
      expect(args16.args).not.toContain("--moe-cache-size");

      const args32 = buildManagedLlamaServerArgs({
        config: { enabled: true, modelPath: "/models/m.gguf" },
        port: 18091,
        apiKey: "tok",
        hostRamBytes: 32 * GIB,
      });
      expect(args32.args[args32.args.indexOf("--cache-ram") + 1]).toBe("2048");

      const args64 = buildManagedLlamaServerArgs({
        config: { enabled: true, modelPath: "/models/m.gguf" },
        port: 18092,
        apiKey: "tok",
        hostRamBytes: 64 * GIB,
      });
      expect(args64.args[args64.args.indexOf("--cache-ram") + 1]).toBe("4096");

      // Explicit override respected, and binary without --cache-ram omits the flag
      const argsOverride = buildManagedLlamaServerArgs({
        config: { enabled: true, modelPath: "/models/m.gguf", cacheRamMb: 512 },
        port: 18093,
        apiKey: "tok",
        hostRamBytes: 64 * GIB,
      });
      expect(argsOverride.args[argsOverride.args.indexOf("--cache-ram") + 1]).toBe("512");

      const noCacheRamCaps = parseLlamaServerHelpOutput("  -c, --ctx-size N\n  --host HOST\n");
      expect(noCacheRamCaps.supportsCacheRam).toBe(false);
      const argsUnsupported = buildManagedLlamaServerArgs({
        config: { enabled: true, modelPath: "/models/m.gguf" },
        port: 18094,
        apiKey: "tok",
        hostRamBytes: 16 * GIB,
        capabilities: noCacheRamCaps,
      });
      expect(argsUnsupported.cacheRamMb).toBe(0);
      expect(argsUnsupported.args).not.toContain("--cache-ram");
    });

    it("live-probes real host /usr/local/lib/ollama/llama-server --help (when installed) and caches by binaryPath + mtime", async () => {
      if (existsSync(HOST_LLAMA_SERVER)) {
        const caps = await probeLlamaServerCapabilities(HOST_LLAMA_SERVER, { forceRefresh: true });
        expect(caps.probed).toBe(true);
        expect(caps.supportsCacheRam).toBe(true);
        expect(caps.supportsNCpuMoe).toBe(true);
        expect(caps.supportsSpecType).toBe(true);
        expect(caps.supportsMmproj).toBe(true);
        expect(caps.moeCacheSizeFlag).toBeNull();
        expect(caps.supportsMoeCacheCpuShare).toBe(false);

        // Cached hit returns identical snapshot without spawning again
        const second = await probeLlamaServerCapabilities(HOST_LLAMA_SERVER);
        expect(second).toBe(caps);
      } else {
        // Fallback check when running on hosts without /usr/local/lib/ollama/llama-server
        let calls = 0;
        const caps = await probeLlamaServerCapabilities("/nonexistent/llama-server", {
          execFileImpl: async () => {
            calls += 1;
            return {
              stdout: "  -c, --ctx-size N\n  -cram, --cache-ram N\n  -ncmoe, --n-cpu-moe N\n",
              stderr: "",
            };
          },
        });
        expect(calls).toBe(1);
        expect(caps.probed).toBe(true);
        expect(caps.supportsCacheRam).toBe(true);
        expect(caps.moeCacheSizeFlag).toBeNull();
      }
    });

    it("enforces decide() max_tokens: 1024 and accurately accounts for weights + KV + ViT scratch + --cache-ram + MoE CPU spill in registerResourceSlot()", async () => {
      const dir = await makeTempDir("astra-p40-llama-live-");
      const fakeBin = join(dir, "llama-server");
      const fakeModel = join(dir, "Qwen3.5-35B-A3B-Q4_K_M.gguf");
      const fakeMmproj = join(dir, "Qwen3.5-35B-A3B-mmproj-F16.gguf");
      await writeFile(fakeBin, "#!/bin/sh\n", "utf8");
      await writeFile(fakeModel, Buffer.alloc(1024));
      await writeFile(fakeMmproj, Buffer.alloc(512));

      // Verify footprint breakdown across dense+mmproj, MoE CPU spill, and CPU-only
      const moeFullGpu = estimateManagedLlamaResourceFootprint({
        modelPath: fakeModel,
        mmprojPath: fakeMmproj,
        modelId: "qwen3.5-35b-a3b-moe",
        gpuLayers: "99",
        contextSize: 32_768,
        kvKeyPrecision: "q8_0",
        kvValuePrecision: "q8_0",
        parallelSlots: 1,
        mtpEnabled: true,
        cpuMoeLayers: null,
        cacheRamMb: 2048,
        modelBytesOverride: 22 * GIB,
        mmprojBytesOverride: 900 * MIB,
      });
      const moeHalfCpuSpill = estimateManagedLlamaResourceFootprint({
        modelPath: fakeModel,
        mmprojPath: fakeMmproj,
        modelId: "qwen3.5-35b-a3b-moe",
        gpuLayers: "99",
        contextSize: 32_768,
        kvKeyPrecision: "q8_0",
        kvValuePrecision: "q8_0",
        parallelSlots: 1,
        mtpEnabled: true,
        cpuMoeLayers: 20,
        cacheRamMb: 2048,
        modelBytesOverride: 22 * GIB,
        mmprojBytesOverride: 900 * MIB,
      });
      expect(moeFullGpu.breakdown.kvCacheBytes).toBeGreaterThan(64 * MIB);
      expect(moeFullGpu.breakdown.vitScratchBytes).toBeGreaterThanOrEqual(384 * MIB);
      expect(moeFullGpu.breakdown.mmprojWeightsBytes).toBe(900 * MIB);
      expect(moeFullGpu.breakdown.cacheRamBytes).toBe(2048 * MIB);
      expect(moeHalfCpuSpill.breakdown.moeCpuSpillBytes).toBeGreaterThan(5 * GIB);
      expect(moeHalfCpuSpill.vramBytes).toBeLessThan(moeFullGpu.vramBytes - 5 * GIB);
      expect(moeHalfCpuSpill.ramBytes).toBeGreaterThan(moeFullGpu.ramBytes + 5 * GIB);

      // Verify live backend decide() sends max_tokens: 1024 and registers enriched ResourceGovernor slot
      let spawnedApiKey = "";
      let spawnedArgs: readonly string[] = [];
      const capturedBodies: Record<string, unknown>[] = [];
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        if (req.headers.authorization !== `Bearer ${spawnedApiKey}`) {
          res.writeHead(401);
          res.end();
          return;
        }
        if (req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"status":"ok"}');
          return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          capturedBodies.push(body);
          res.writeHead(200, { "content-type": "application/json" });
          const isDecide = JSON.stringify(body["messages"] ?? "").includes("binary verifier");
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: isDecide ? '{"claimed": 0.9}' : "I started the build.",
                  },
                },
              ],
            }),
          );
        });
      });
      await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
      const port = (server.address() as AddressInfo).port;
      cleanups.push(
        () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
      );

      const governor = new ResourceGovernor({
        hardwareProfile: {
          cpuThreads: 8,
          systemRamBytes: 16 * GIB,
          gpuName: "RTX 4070",
          gpuVendor: "nvidia",
          totalVramBytes: 12 * GIB,
          freeVramBytes: 11 * GIB,
          unifiedMemory: false,
          activeGameOrRender: false,
        },
      });

      const backend = new ManagedLlamaServerBackend({
        config: {
          enabled: true,
          binaryPath: fakeBin,
          modelPath: fakeModel,
          modelId: "qwen3.5-35b-a3b-moe",
          mmprojPath: fakeMmproj,
          contextSize: 16_384,
          cpuMoeLayers: 12,
          moeCacheSizeMb: 4096,
        },
        resourceGovernor: governor,
        probeCapabilities: async (bin) =>
          parseLlamaServerHelpOutput("-c, --ctx-size N\n-cram, --cache-ram N\n-ncmoe, --n-cpu-moe N\n", bin, 1),
        allocatePort: async () => port,
        spawnImpl: (_cmd, args) => {
          spawnedArgs = args;
          spawnedApiKey = args[args.indexOf("--api-key") + 1] ?? "";
          return new FakeLlamaChildProcess() as unknown as ChildProcess;
        },
      });
      cleanups.push(() => backend.dispose());

      const session = backend.createSession({
        taskId: "h4-decide",
        modelId: "qwen3.5-35b-a3b-moe",
        systemPrompt: "You are Astra.",
      });
      await session.prompt("Kick off build");
      const decision = await session.decide({
        claimed: {
          instruction: "Did assistant claim action?",
          criteria: { true: "Claimed", false: "Did not claim" },
        },
      });
      expect(decision.claimed.value).toBe(0.9);

      // Verify §3 decide() max_tokens === 1024
      const decideBody = capturedBodies.find((b) =>
        JSON.stringify(b["messages"] ?? "").includes("binary verifier"),
      );
      expect(decideBody?.["max_tokens"]).toBe(1024);
      expect(decideBody?.["chat_template_kwargs"]).toEqual({ enable_thinking: false });

      // Verify 16 GiB host RAM -> --cache-ram 1024 & no invalid --moe-cache-size
      expect(spawnedArgs[spawnedArgs.indexOf("--cache-ram") + 1]).toBe("1024");
      expect(spawnedArgs).not.toContain("--moe-cache-size");

      // Verify governor slot includes --cache-ram (1024 MiB) + ViT scratch + KV cache
      const llmSlot = governor.getSnapshot().slots.find((s) => s.id === "llm");
      expect(llmSlot).toBeDefined();
      expect(llmSlot?.ramBytes ?? 0).toBeGreaterThanOrEqual(1024 * MIB + 256 * MIB);
      expect(llmSlot?.vramBytes ?? 0).toBeGreaterThan(384 * MIB + 384 * MIB);
    });
  });

  describe("5. Sealed proactiveTuning.ts (proactive-rules.enc), legacy migration, lock guard & backup/zpDataDir registration", () => {
    it("seals rules in proactive-rules.enc, migrates & securely unlinks legacy proactive-rules.json, refuses locked access, and registers with profileBackup & zpDataDir", async () => {
      // Static invariants: zero fs.writeFileSync in proactiveTuning.ts + zpDataDir + profileBackup registries
      const tuningSrc = readFileSync(join(ROOT, "src", "core", "proactiveTuning.ts"), "utf8");
      expect(tuningSrc).not.toContain("writeFileSync");
      expect(PROACTIVE_RULES_SEALED_FILE).toBe("proactive-rules.enc");
      expect(SEALED_NAME.test(PROACTIVE_RULES_SEALED_FILE)).toBe(true);
      expect(SEALED_FILES.some(([stem]) => stem === "proactive-rules")).toBe(true);
      expect(isPatternStateFile(PROACTIVE_RULES_SEALED_FILE)).toBe(true);
      expect(PROFILE_STATE_FILES.length).toBeLessThanOrEqual(36);

      // 1. One-time legacy plaintext migration + secure unlink
      const dir = await makeTempDir("astra-p40-proactive-sealed-");
      const legacyFile = join(dir, LEGACY_PROACTIVE_RULES_FILE);
      const sealedFile = join(dir, PROACTIVE_RULES_SEALED_FILE);
      const nowIso = "2026-12-08T12:00:00.000Z";
      await writeFile(
        legacyFile,
        JSON.stringify(
          {
            version: 1,
            rules: {
              build_result: {
                category: "build_result",
                enabled: true,
                delivery: "phone",
                minConsecutiveCount: 3,
                holdUntilFree: true,
                updatedAt: nowIso,
              },
              missed_backup: {
                category: "missed_backup",
                enabled: false,
                delivery: "both",
                minConsecutiveCount: 2,
                holdUntilFree: false,
                updatedAt: nowIso,
              },
              reminder: {
                category: "reminder",
                enabled: true,
                delivery: "desktop",
                minConsecutiveCount: 1,
                holdUntilFree: true,
                updatedAt: nowIso,
              },
              post_activity_recap: {
                category: "post_activity_recap",
                enabled: true,
                delivery: "phone",
                minConsecutiveCount: 1,
                holdUntilFree: false,
                updatedAt: nowIso,
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const store = new EncryptedStore({ dataDir: dir, passphrase: "p40-proactive-passphrase" });
      const engine = new ProactiveTuningEngine({
        rulesFilePath: legacyFile,
        encryptedStore: store,
      });
      expect(engine.sealed).toBe(true);
      expect(engine.isLocked()).toBe(false);

      await engine.load();
      expect(existsSync(sealedFile)).toBe(true);
      expect(existsSync(legacyFile)).toBe(false);
      expect(engine.getRule("build_result").minConsecutiveCount).toBe(3);
      expect(engine.getRule("build_result").delivery).toBe("phone");
      expect(engine.getRule("missed_backup").enabled).toBe(false);

      // Sealed bytes must NOT expose plaintext rule content on disk
      const sealedRaw = await readFile(sealedFile, "utf8");
      expect(sealedRaw).not.toContain("build_result");
      expect(sealedRaw).not.toContain("missed_backup");

      // Further edits persist sealed and reload identically (without creating any plaintext JSON)
      engine.setRule("reminder", { delivery: "both", enabled: false });
      await engine.save();
      expect(existsSync(legacyFile)).toBe(false);

      // A later planted plaintext file must NOT overwrite existing sealed proactive-rules.enc
      await writeFile(
        legacyFile,
        JSON.stringify({
          version: 1,
          rules: {
            build_result: { category: "build_result", enabled: true, delivery: "desktop", minConsecutiveCount: 1, holdUntilFree: false, updatedAt: nowIso },
            missed_backup: { category: "missed_backup", enabled: true, delivery: "desktop", minConsecutiveCount: 1, holdUntilFree: false, updatedAt: nowIso },
            reminder: { category: "reminder", enabled: true, delivery: "desktop", minConsecutiveCount: 1, holdUntilFree: false, updatedAt: nowIso },
            post_activity_recap: { category: "post_activity_recap", enabled: true, delivery: "desktop", minConsecutiveCount: 1, holdUntilFree: false, updatedAt: nowIso },
          },
        }),
        "utf8",
      );
      const reloaded = new ProactiveTuningEngine({ rulesFilePath: legacyFile, encryptedStore: store });
      await reloaded.load();
      expect(reloaded.getRule("reminder").delivery).toBe("both");
      expect(reloaded.getRule("reminder").enabled).toBe(false);
      expect(reloaded.getRule("build_result").minConsecutiveCount).toBe(3);
      await rm(legacyFile, { force: true });

      // 2. Fail-closed isLocked() / assertUnlocked() guard refuses load, save, setRule, resetRules, and speech mutations
      let locked = true;
      const lockedEngine = new ProactiveTuningEngine({
        encryptedStore: store,
        isLocked: () => locked,
      });
      expect(lockedEngine.isLocked()).toBe(true);
      expect(() => lockedEngine.assertUnlocked()).toThrow(/locked/i);
      await expect(lockedEngine.load()).rejects.toThrow(/locked/i);
      await expect(lockedEngine.save()).rejects.toThrow(/locked/i);
      expect(() => lockedEngine.setRule("build_result", { enabled: false })).toThrow(/locked/i);
      expect(() => lockedEngine.resetRules()).toThrow(/locked/i);
      expect(() => lockedEngine.tuneProactivityFromSpeech("mute reminders")).toThrow(/locked/i);
      // In-memory defaults remain untouched after failed locked mutations
      expect(lockedEngine.getRule("build_result").enabled).toBe(true);
      expect(lockedEngine.getRule("reminder").enabled).toBe(true);

      // Unlocking immediately restores full access
      locked = false;
      expect(lockedEngine.isLocked()).toBe(false);
      await lockedEngine.load();
      expect(lockedEngine.getRule("reminder").delivery).toBe("both");

      // 3. Profile backup export & restore round-trips proactive-rules.enc cleanly across a new passphrase/computer!
      const backupPath = join(await makeTempDir("astra-p40-backup-out-"), "profile.anprof");
      const exported = await exportProfileBackup(dir, backupPath, {
        passphrase: "backup-transfer-passphrase",
        encryptedStore: store,
      });
      expect(exported.files.some((f) => f.name === PROACTIVE_RULES_SEALED_FILE)).toBe(true);

      const inspected = await inspectProfileBackup(backupPath, {
        passphrase: "backup-transfer-passphrase",
      });
      expect(inspected.files.some((f) => f.name === PROACTIVE_RULES_SEALED_FILE)).toBe(true);

      const targetDir = await makeTempDir("astra-p40-restore-target-");
      const targetStore = new EncryptedStore({
        dataDir: targetDir,
        passphrase: "target-computer-passphrase",
      });
      await importProfileBackup(backupPath, targetDir, {
        passphrase: "backup-transfer-passphrase",
        targetEncryptedStore: targetStore,
      });
      expect(existsSync(join(targetDir, PROACTIVE_RULES_SEALED_FILE))).toBe(true);

      const restoredEngine = new ProactiveTuningEngine({ encryptedStore: targetStore });
      await restoredEngine.load();
      expect(restoredEngine.getRule("build_result").minConsecutiveCount).toBe(3);
      expect(restoredEngine.getRule("build_result").delivery).toBe("phone");
      expect(restoredEngine.getRule("reminder").delivery).toBe("both");
      expect(restoredEngine.getRule("reminder").enabled).toBe(false);
    });
  });
});
