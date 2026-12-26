import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { FuseV1Options } from "@electron/fuses";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTools } from "../src/core/agentTools.ts";
import { ConfigStore } from "../src/core/config.ts";
import {
  defaultDomBridgeSocketPath,
  discoverDomBridgeEndpoints,
  encodeNativeMessage,
  NATIVE_HOST_NAME,
} from "../src/core/semanticBridge.ts";
import * as semanticBridgeTransport from "../src/core/semanticBridgeTransport.ts";
import { buildCloudCascadeRpcHandlers } from "../src/daemon/handlers/cloudCascadeRpc.ts";
import { createRealtimeReflexHandlers } from "../src/daemon/handlers/realtimeReflexHandlers.ts";
import { createVoiceAudioHandlers } from "../src/daemon/handlers/voiceAudioHandlers.ts";
import { EXPERIMENTAL_OPTION_DESCRIPTIONS } from "../src/shared/studioTools.ts";
import { inferRuntimeArtifactMetadata } from "../scripts/sign-release.ts";
import { verifyReleaseReadiness } from "../scripts/verify-release-readiness.mjs";

const ROOT = join(import.meta.dirname, "..");
const tempDirs: string[] = [];

async function makeTmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Audit Wave 5 Follow-up (PR #379 review items)", () => {
  it("#15: keeps RunAsNode enabled for packaged helpers while locking all 5 other Electron fuses", async () => {
    const { REQUIRED_ELECTRON_FUSES } = (await import(
      pathToFileURL(join(ROOT, "scripts/apply-electron-fuses.mjs")).href
    )) as { REQUIRED_ELECTRON_FUSES: Record<number, boolean | number> };
    expect(REQUIRED_ELECTRON_FUSES[FuseV1Options.RunAsNode]).toBe(true);
    expect(REQUIRED_ELECTRON_FUSES[FuseV1Options.EnableCookieEncryption]).toBe(true);
    expect(REQUIRED_ELECTRON_FUSES[FuseV1Options.EnableNodeOptionsEnvironmentVariable]).toBe(false);
    expect(REQUIRED_ELECTRON_FUSES[FuseV1Options.EnableNodeCliInspectArguments]).toBe(false);
    expect(REQUIRED_ELECTRON_FUSES[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]).toBe(true);
    expect(REQUIRED_ELECTRON_FUSES[FuseV1Options.OnlyLoadAppFromAsar]).toBe(true);

    const readiness = await verifyReleaseReadiness({ rootDir: ROOT });
    expect(readiness.checks.find((c) => c.id === "electron-fuses")?.ok).toBe(true);
  });

  it("#16: deduplicates byte-identical release artifacts and fails on colliding differing bytes", async () => {
    const yml = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8");
    const match = /Consolidate artifacts & compute unified SHA256SUMS\.txt\s+run: \|\n([\s\S]*?)\n\s+# The key goes from/.exec(
      yml,
    );
    expect(match?.[1]).toBeTruthy();
    const rawScript = (match?.[1] ?? "")
      .split("\n")
      .map((line) => line.replace(/^ {10}/, ""))
      .join("\n");

    // (a) Identical browser extension zips across 3 artifact dirs succeed and deduplicate.
    const sameDir = await makeTmp("astra-w5f-rel-same-");
    for (const sub of ["ext-mac-x64", "ext-mac-arm64", "ext-store"]) {
      const p = join(sameDir, "release-artifacts", sub);
      mkdirSync(p, { recursive: true });
      writeFileSync(join(p, "astra-navi-browser-bridge-chrome.zip"), "IDENTICAL_ZIP_BYTES");
    }
    execFileSync("bash", ["-c", rawScript], { cwd: sameDir, encoding: "utf8" });
    expect(readdirSync(join(sameDir, "upload")).sort()).toEqual([
      "SHA256SUMS.txt",
      "astra-navi-browser-bridge-chrome.zip",
    ]);

    // (b) Same filename with differing contents MUST fail non-zero.
    const diffDir = await makeTmp("astra-w5f-rel-diff-");
    const d1 = join(diffDir, "release-artifacts", "a");
    const d2 = join(diffDir, "release-artifacts", "b");
    mkdirSync(d1, { recursive: true });
    mkdirSync(d2, { recursive: true });
    writeFileSync(join(d1, "app.zip"), "BYTES_ONE");
    writeFileSync(join(d2, "app.zip"), "BYTES_TWO");
    expect(() => execFileSync("bash", ["-c", rawScript], { cwd: diffDir, stdio: "pipe" })).toThrow();
  });

  it("#17: skips all win-hands-*.exe helper binaries while still classifying real Windows installers", () => {
    expect(inferRuntimeArtifactMetadata("win-hands.exe")).toBeNull();
    expect(inferRuntimeArtifactMetadata("win-hands-win-x64.exe")).toBeNull();
    expect(inferRuntimeArtifactMetadata("win-hands-win-arm64.exe")).toBeNull();
    expect(inferRuntimeArtifactMetadata("Win-Hands-Win-X64.EXE")).toBeNull();

    const installer = inferRuntimeArtifactMetadata("Astra Navi Desktop Setup 1.0.0-beta.6.exe");
    expect(installer).toMatchObject({
      kind: "app",
      platform: "win32",
      format: "nsis",
    });
  });

  it("#18: migrates microSandbox off once when bwrap is unavailable and keeps direct fail-closed enforcement", async () => {
    const dir = await makeTmp("astra-w5f-sandbox-");
    const cfgPath = join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        tier10: { microSandbox: true },
        offline: { autoDetect: false, autoDetectDefaultOff: true },
      }),
    );

    const dryMod = await import("../src/core/dryRun.ts");
    const spy = vi.spyOn(dryMod, "defaultProbeBwrapIsolation").mockResolvedValue(false);
    const cfg = new ConfigStore(cfgPath);
    await cfg.load();
    await cfg.whenSaved();
    expect(cfg.value.tier10.microSandbox).toBe(false);
    expect(cfg.value.microSandboxChecked).toBe(true);

    // Once checked, reloading preserves user state without re-resetting.
    spy.mockRestore();
    const cfgChecked = new ConfigStore(cfgPath);
    writeFileSync(
      cfgPath,
      JSON.stringify({
        tier10: { microSandbox: true },
        microSandboxChecked: true,
        offline: { autoDetect: false, autoDetectDefaultOff: true },
      }),
    );
    await cfgChecked.load();
    expect(cfgChecked.value.tier10.microSandbox).toBe(true);

    // Direct createTools({ microSandbox: true }) still fails closed if bwrap vanishes.
    const spy2 = vi.spyOn(dryMod, "defaultProbeBwrapIsolation").mockResolvedValue(false);
    const tools = createTools({
      policy: () => ({ workspace: dir, home: dir }),
      microSandbox: true,
      ask: async () => true,
      signal: () => new AbortController().signal,
      step: () => undefined,
      activity: () => undefined,
      ran: () => undefined,
      log: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
    } as never);
    const runCmd = (
      tools as unknown as Record<
        string,
        { handler: (a: { command: string; why: string }) => Promise<string> }
      >
    )["run_command"];
    expect((await runCmd?.handler({ command: "echo nope", why: "test" })) ?? "").toMatch(
      /Micro-Sandbox Execution is enabled/i,
    );
    spy2.mockRestore();
  });

  it("§4-1: leaves zero unlabeled visible input, select, or textarea controls across src/renderer", () => {
    const unlabeled: string[] = [];
    const walk = (d: string): string[] => {
      const out: string[] = [];
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) out.push(...walk(p));
        else if (/\.(html|ts)$/.test(e.name)) out.push(p);
      }
      return out;
    };
    for (const file of walk(join(ROOT, "src/renderer"))) {
      const s = readFileSync(file, "utf8");
      const forLabels = new Set([...s.matchAll(/<label\b[^>]*for="([^"]+)"/g)].map((m) => m[1]));
      const stripped = s.replace(/<label\b[^>]*>[\s\S]*?<\/label>/gi, (m) =>
        "\n".repeat((m.match(/\n/g) || []).length),
      );
      for (const m of stripped.matchAll(/<(input|select|textarea)\b[^>]*>/gi)) {
        const t = m[0];
        if (/type="(?:hidden|submit|button)"/i.test(t) || /\$\{/.test(t) || /const |type |interface /.test(t)) {
          continue;
        }
        const id = (t.match(/\bid="([^"]+)"/) || [])[1] || "";
        if (!/\baria-label(?:ledby)?="/i.test(t) && !/\bplaceholder="/i.test(t) && !(id && forLabels.has(id))) {
          unlabeled.push(`${file}: ${t}`);
        }
      }
      const lines = s.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        const m = (lines[i] ?? "").match(/(?:const|let)\s+(\w+)\s*=\s*document\.createElement\(["'](input|select|textarea)["']\)/);
        if (!m?.[1]) continue;
        const v = m[1];
        const win = lines.slice(Math.max(0, i - 5), Math.min(lines.length, i + 30)).join("\n");
        const hasAria = new RegExp(`\\b${v}\\.(?:setAttribute\\(["']aria-label|ariaLabel|placeholder|title)`).test(win);
        const wrapped = new RegExp(`\\.append(?:Child)?\\([^)]*\\b${v}\\b`).test(win) && /createElement\(["']label["']\)/.test(win);
        const hasFor = /htmlFor\s*=/.test(win);
        const isHidden = new RegExp(`\\b${v}\\.type\\s*=\\s*["']hidden["']`).test(win);
        const isFile = new RegExp(`\\b${v}\\.type\\s*=\\s*["']file["']`).test(win);
        if (!hasAria && !wrapped && !hasFor && !isHidden && !isFile) {
          unlabeled.push(`${file}:${i + 1}: ${(lines[i] ?? "").trim()}`);
        }
      }
    }
    expect(unlabeled).toEqual([]);
  });

  it("§4-2: discovers Windows sibling named pipes from registry while filtering dead/malformed entries", async () => {
    const dir = await makeTmp("astra-w5f-pipes-");
    writeFileSync(
      join(dir, "pipe-100.json"),
      JSON.stringify({ pipePath: "\\\\.\\pipe\\astra-navi-dom-bridge-100", pid: 100 }),
    );
    writeFileSync(
      join(dir, "pipe-200.json"),
      JSON.stringify({ pipePath: "\\\\.\\pipe\\astra-navi-dom-bridge-200", pid: 200 }),
    );
    writeFileSync(
      join(dir, "pipe-300.json"),
      JSON.stringify({ pipePath: "/not-a-pipe", pid: 300 }),
    );
    writeFileSync(join(dir, "pipe-400.json"), "{not-json");

    const found = discoverDomBridgeEndpoints("\\\\.\\pipe\\astra-navi-dom-bridge", {
      platform: "win32",
      registryDir: dir,
      isPidAlive: (pid) => pid === 100,
    });
    expect(found).toEqual([
      "\\\\.\\pipe\\astra-navi-dom-bridge",
      "\\\\.\\pipe\\astra-navi-dom-bridge-100",
    ]);

    const hostSrc = readFileSync(join(ROOT, "browser-bridge/native-host.mjs"), "utf8");
    expect(hostSrc).toContain("exclusive: true");
    expect(hostSrc).toContain("windowsDomPipeRegistryDir");
  });

  it("§4-3..§4-5: wires computeAudio, sentinel.attachSidecar, honest pushEvents, and NightWatch frame evaluation", async () => {
    const dir = await makeTmp("astra-w5f-wiring-");
    const cfg = new ConfigStore(join(dir, "config.json"));
    await cfg.load();
    await cfg.update({
      computeAudio: {
        preferredQuant: "MXFP4",
        experimentalFp4OptIn: true,
        audioTier: "kyutai_unmute_moshi",
        byoEndpoints: {
          kyutaiMoshiUrl: "",
          vllmOmniUrl: "",
          sglangLladaUrl: "",
          audio2Face3dUrl: "",
        },
        consents: {
          ccBy40Accepted: true,
          ccBy40AcceptedAtIso: "2026-12-22T00:00:00.000Z",
          nvidiaOpenModelAccepted: false,
          nvidiaOpenModelAcceptedAtIso: null,
        },
      },
    });

    // cloudCascadeHandlers forwards computeAudio quant settings
    const cascadeSrc = readFileSync(join(ROOT, "src/daemon/handlers/cloudCascadeHandlers.ts"), "utf8");
    expect(cascadeSrc).toContain("preferredQuant: deps.config.value.computeAudio.preferredQuant");
    expect(cascadeSrc).toContain("optInFp4: deps.config.value.computeAudio.experimentalFp4OptIn");

    // voiceAudioHandlers exposes hydrated AudioRuntimeTierManager status via RPC
    const voice = createVoiceAudioHandlers({
      config: cfg,
      dataPath: dir,
      getBrain: () => null,
      getResourceGovernor: () => null,
    } as never);
    const voiceRpc = voice.buildRpcHandlers();
    const audioSnap = (await voiceRpc["voice.audioRuntimeStatus"]?.({}, {} as never)) as {
      byoEndpoints?: Record<string, unknown>;
      consents?: { ccBy40Accepted?: boolean };
    };
    expect(audioSnap.consents?.ccBy40Accepted).toBe(true);

    // cloudCascadeRpc exposes sentinel.attachSidecar calling attachConfiguredSidecar
    const attachSpy = vi.fn(async () => ({ attached: true }));
    const cascadeRpc = buildCloudCascadeRpcHandlers({
      deps: {
        config: cfg,
        getResourceGovernor: () => ({
          tier1Sentinel: { attachConfiguredSidecar: attachSpy },
          getSentinelPlaneSnapshot: () => null,
        }),
      } as never,
      getDistributedFabric: () => null,
      getManagedLlamaServer: () => null,
      getEffectiveInferenceLocality: () => ({ leavesMachine: false }),
      fasterReplies: { buildRpcHandlers: () => ({}), removeWithoutBrain: async () => {} },
    } as never);
    await cascadeRpc["sentinel.attachSidecar"]?.(
      {
        config: { kind: "llama-cpu-ternary", baseUrl: "http://127.0.0.1:18080" },
      },
      {} as never,
    );
    expect(attachSpy).toHaveBeenCalledTimes(1);

    // pushEvents marked honestly not wired
    expect(EXPERIMENTAL_OPTION_DESCRIPTIONS.pushEvents.wiredToRuntime).toBe(false);

    // NightWatch evaluates ROI frames inside feedObservedFrame when enabled and skips when disabled
    const reflex = createRealtimeReflexHandlers({
      config: cfg,
      isLocked: () => false,
      getGameWatch: () => null,
      getResourceGovernor: () => null,
      reflexBinaryPath: null,
    });
    const enabledRes = await reflex.feedObservedFrame({
      width: 4,
      height: 4,
      luma: new Uint8Array(16).fill(128),
      atMs: 1_000,
      modalAlertScore: 0.95,
      activeBrainReasoning: true,
    });
    expect(enabledRes).toMatchObject({ dispatched: false, reason: "night_watch_interrupt" });
    expect((await reflex.getStatus()).telemetry.nightWatchInterrupts).toBe(1);

    await reflex.configure({ nightWatchEnabled: false });
    const disabledRes = await reflex.feedObservedFrame({
      width: 4,
      height: 4,
      luma: new Uint8Array(16).fill(128),
      atMs: 1_100,
      modalAlertScore: 0.95,
      activeBrainReasoning: true,
    });
    expect(disabledRes.reason).not.toBe("night_watch_interrupt");
    expect((await reflex.getStatus()).telemetry.nightWatchInterrupts).toBe(1);
    await reflex.dispose();
  });

  it("§6: keeps semanticBridge.ts under 2,000 LOC while re-exporting transport helpers", () => {
    const loc = readFileSync(join(ROOT, "src/core/semanticBridge.ts"), "utf8").split("\n").length;
    expect(loc).toBeLessThan(2_000);
    expect(NATIVE_HOST_NAME).toBe(semanticBridgeTransport.NATIVE_HOST_NAME);
    expect(encodeNativeMessage).toBe(semanticBridgeTransport.encodeNativeMessage);
    expect(defaultDomBridgeSocketPath).toBe(semanticBridgeTransport.defaultDomBridgeSocketPath);
    expect(discoverDomBridgeEndpoints).toBe(semanticBridgeTransport.discoverDomBridgeEndpoints);
  });
});
