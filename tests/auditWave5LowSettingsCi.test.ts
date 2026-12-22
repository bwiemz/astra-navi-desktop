import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AudioRuntimeTierManager } from "../src/core/audioRuntimeTiers.ts";
import { ConfigStore } from "../src/core/config.ts";
import { parseKeys } from "../src/core/hands.ts";
import { createConfiguredNpuSentinelClient } from "../src/core/npuSentinelSidecar.ts";
import { Tier1SentinelPlane } from "../src/core/sentinelPlane.ts";
import { createTools } from "../src/core/agentTools.ts";
import { NightWatchWatcher } from "../src/core/visionSidecar.ts";
import { WyomingMultiRoomBridgeServer } from "../src/core/wyomingMultiRoom.ts";
import { SettingsPatchSchema } from "../src/main/settingsSchema.ts";
import { readStageEmbodimentConfig } from "../src/main/bootstrap/stageRuntimeHelpers.ts";
import { registerDesktopIpc } from "../src/main/desktopIpc.ts";
import {
  EXPERIMENTAL_OPTION_DESCRIPTIONS,
  type ExperimentalOptionMeta,
} from "../src/shared/studioTools.ts";
import { createTrayMenu, type TrayDeps } from "../src/main/tray.ts";
import {
  COMPUTE_AUDIO_IPC_CHANNELS,
  registerComputeAudioIpc,
} from "../src/main/settingsHandlers/computeAudioIpc.ts";
import { expectWithinPerfBudget, STRICT_PERF_BUDGETS } from "./helpers/perfBudget.ts";

const ROOT = resolve(import.meta.dirname, "..");

const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  app: { quit: vi.fn(), relaunch: vi.fn(), exit: vi.fn(), getAppPath: () => process.cwd() },
  Menu: { buildFromTemplate: (t: unknown[]) => t },
  nativeImage: { createFromBitmap: () => ({}) },
  Tray: class {
    setToolTip() {}
    on() {}
    setContextMenu(m: unknown) {
      lastTrayMenu = m as { label?: string; click?: () => void }[];
    }
  },
  ipcMain: {
    handle: (ch: string, fn: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(ch, fn);
    },
    on: vi.fn(),
    removeListener: vi.fn(),
    removeHandler: (ch: string) => {
      ipcHandlers.delete(ch);
    },
  },
  clipboard: { writeText: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  shell: { openExternal: vi.fn() },
  screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }) },
}));
let lastTrayMenu: { label?: string; click?: () => void }[] = [];

describe("Wave D: Low items, no-op settings, tests/CI, structure, claims, bundle, fuses & audit", () => {
  it("L1-L3: uses relaunchCleanly, reports honest 0 freed VRAM on 2D yield, and routes tray newConversation in attached mode", () => {
    const mainIndex = readFileSync(join(ROOT, "src/main/index.ts"), "utf8");
    const safeModeBlock = mainIndex.slice(mainIndex.indexOf("async function restartInSafeMode()"));
    expect(safeModeBlock.slice(0, 260)).toContain("relaunchCleanly(");
    expect(safeModeBlock.slice(0, 260)).not.toContain("app.exit(0)");

    const eventsSrc = readFileSync(
      join(ROOT, "src/main/bootstrap/attachedAndDesktopEvents.ts"),
      "utf8",
    );
    expect(eventsSrc).toContain("freedVramBytes: 0");
    expect(eventsSrc).not.toContain("512 * 1024 * 1024");

    const newConversation = vi.fn(async () => undefined);
    const toldStopped = vi.fn();
    const cfg = new ConfigStore(join(tmpdir(), "wave-d-nonexistent-tray.json"));
    const tray = createTrayMenu({
      config: cfg,
      windowTitle: "Astra Navi",
      mainWindow: () => null,
      brain: () => null,
      newConversation,
      reach: () => null,
      initiative: () => null,
      voiceBackend: () => null,
      designedVoices: () => [],
      fullVoiceReady: () => false,
      startAtLogin: () => false,
      noteStartAtLogin: () => undefined,
      nameRequired: () => false,
      showWindow: () => undefined,
      openSettings: () => undefined,
      sendToWindow: () => undefined,
      chooseBrain: () => undefined,
      chooseLanguage: () => undefined,
      chooseVoice: () => undefined,
      setWatching: async () => undefined,
      setHearingPc: async () => undefined,
      setStationOpen: async () => undefined,
      setHandsOff: async () => undefined,
      showSelfCheck: async () => undefined,
      showActions: async () => undefined,
      showLearned: async () => undefined,
      forgetConversations: async () => undefined,
      toldStopped,
      importModel: async () => undefined,
      removeModel: async () => undefined,
    } satisfies TrayDeps);
    tray.createTray();
    const item = lastTrayMenu.find((m) => m.label === "Start a new conversation");
    expect(item?.click).toBeTypeOf("function");
    item?.click?.();
    expect(newConversation).toHaveBeenCalledTimes(1);
    expect(toldStopped).toHaveBeenCalledTimes(1);
  });

  it("L4: marks onboarding wizard as modal dialog and names static Settings & Workbench controls", () => {
    const html = readFileSync(join(ROOT, "src/renderer/settings.html"), "utf8");
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="wiz-dialog-title"');
    for (const id of [
      "enc-recovery-secret",
      "enc-quarantine-confirm",
      "wiz-brain-select",
      "wiz-voice",
      "listener-localapi-host",
      "listener-localapi-port",
      "listener-mcp-host",
      "listener-mcp-port",
      "listener-a2a-host",
      "listener-a2a-port",
      "listener-wyoming-host",
      "listener-wyoming-port",
    ]) {
      const m = html.match(new RegExp(`<[^>]*id="${id}"[^>]*>`));
      expect(m?.[0], `missing aria-label on #${id}`).toContain("aria-label=");
    }
    const onboarding = readFileSync(join(ROOT, "src/renderer/src/settings/onboarding.ts"), "utf8");
    expect(onboarding).toContain("installWizardFocusTrap");
    expect(onboarding).toContain('event.key === "Escape"');
    expect(onboarding).toContain("setWizardBackgroundInert");
  });

  it("L5: raises WyomingMultiRoomBridgeServer audio-chunk limit to sustain 60 s/min speech", () => {
    const src = readFileSync(join(ROOT, "src/core/wyomingMultiRoom.ts"), "utf8");
    expect(src).toContain("DEFAULT_MAX_FRAMES_PER_MIN = 120_000");
    expect(WyomingMultiRoomBridgeServer).toBeTypeOf("function");
  });

  it("L7: starts/stops PhoneWearRelayService BT listener and stops fake 'Queued' claims", () => {
    const phone = readFileSync(
      join(ROOT, "phone-app/java/app/astranavi/station/PhoneWearRelayService.java"),
      "utf8",
    );
    const mainAct = readFileSync(
      join(ROOT, "phone-app/java/app/astranavi/station/MainActivity.java"),
      "utf8",
    );
    const watch = readFileSync(
      join(ROOT, "wear-app/java/app/astranavi/watch/WearPhoneRelayClient.java"),
      "utf8",
    );
    expect(phone).toContain("startBluetoothRelayListener");
    expect(phone).toContain("stopBluetoothRelayListener");
    expect(mainAct).toContain("PhoneWearRelayService.startBluetoothRelayListener");
    expect(mainAct).toContain("PhoneWearRelayService.stopBluetoothRelayListener");
    expect(watch).not.toContain("Queued for paired phone Bluetooth relay");
    expect(watch).toContain("bluetooth-unavailable");
  });

  it("L8: handles punctuation shortcuts without dropping keys and wires native Linux read_selection", () => {
    expect(parseKeys("ctrl++")).toEqual(["ctrl", "plus"]);
    expect(parseKeys("ctrl+shift++")).toEqual(["ctrl", "shift", "plus"]);
    expect(parseKeys("ctrl+-")).toEqual(["ctrl", "minus"]);
    expect(parseKeys("ctrl+/")).toEqual(["ctrl", "slash"]);
    const winCs = readFileSync(join(ROOT, "hands/win-hands-native/Program.cs"), "utf8");
    expect(winCs).toContain("ExtractRequestIdJson");
    expect(winCs).toContain("Unsupported Windows key token");
    const linuxTs = readFileSync(join(ROOT, "src/core/platform/linux.ts"), "utf8");
    expect(linuxTs).toContain('sup.call<Record<string, unknown>>("read_selection"');
    const handsPy = readFileSync(join(ROOT, "hands/hands.py"), "utf8");
    expect(handsPy).toContain('"plus": 13');
    expect(handsPy).toContain('"slash": 53');
  });

  it("L9 & D5: pins GitHub Actions to 40-hex SHAs, separates win-hands arch names, and scans deps/CodeQL", () => {
    const release = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8");
    const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    const scan = readFileSync(join(ROOT, ".github/workflows/security-scan.yml"), "utf8");
    expect(release).toContain("upload/win-hands-win-x64.exe");
    expect(release).toContain("upload/win-hands-win-arm64.exe");
    expect(release).toMatch(/^permissions:\n {2}contents: read/m);
    expect(ci).toMatch(/^permissions:\n {2}contents: read/m);
    expect(ci).toContain("perf-budgets:");
    expect(scan).toContain("npm audit --audit-level=high");
    expect(scan).toContain("github/codeql-action/analyze@");
    expect(scan).not.toContain("PLUGIN_RELEASE_KEY_PEM");
    for (const [name, yml] of [
      ["release.yml", release],
      ["ci.yml", ci],
      ["security-scan.yml", scan],
    ] as const) {
      for (const m of yml.matchAll(/uses:\s+([^\s#]+)/g)) {
        expect(m[1], `${name} action not SHA-pinned: ${m[1]}`).toMatch(/@[0-9a-f]{40}$/);
      }
    }
  });

  it("N1: marks unwired tier10 flags honestly and enforces fail-closed microSandbox", async () => {
    const entries = Object.entries(EXPERIMENTAL_OPTION_DESCRIPTIONS) as [
      keyof typeof EXPERIMENTAL_OPTION_DESCRIPTIONS,
      Omit<ExperimentalOptionMeta, "key" | "enabled">,
    ][];
    expect(entries.length).toBe(20);
    expect(EXPERIMENTAL_OPTION_DESCRIPTIONS.microSandbox.wiredToRuntime).toBe(true);
    expect(EXPERIMENTAL_OPTION_DESCRIPTIONS.pushEvents.wiredToRuntime).toBe(false);
    expect(EXPERIMENTAL_OPTION_DESCRIPTIONS.loraSubAgents.wiredToRuntime).toBe(false);

    // microSandbox fails closed without running host command when bwrap probe is unavailable
    const ws = await mkdtemp(join(tmpdir(), "wave-d-sandbox-"));
    try {
      const dryMod = await import("../src/core/dryRun.ts");
      const spy = vi.spyOn(dryMod, "defaultProbeBwrapIsolation").mockResolvedValue(false);
      const tools = createTools({
        policy: () => ({ workspace: ws, home: ws }),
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
      expect(runCmd).toBeDefined();
      const out = (await runCmd?.handler({
        command: "echo should-not-run",
        why: "sandbox test",
      })) ?? "";
      spy.mockRestore();
      expect(out).toMatch(/Micro-Sandbox Execution is enabled/i);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("N2: persists Compute & Audio quant, FP4 opt-in, tier, endpoints, and license consents across restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wave-d-compute-"));
    const cfgPath = join(dir, "config.json");
    try {
      const cfg1 = new ConfigStore(cfgPath);
      await cfg1.load();
      ipcHandlers.clear();
      registerComputeAudioIpc({
        deps: { config: cfg1 } as never,
        assertSettingsWindow: () => undefined,
        audioManager: new AudioRuntimeTierManager({ platform: "linux", wsl2Detected: true }),
      });
      const setQuant = ipcHandlers.get(COMPUTE_AUDIO_IPC_CHANNELS.setQuantPreference);
      const setConsent = ipcHandlers.get(COMPUTE_AUDIO_IPC_CHANNELS.setByoLicenseConsent);
      if (!setQuant || !setConsent) throw new Error("Missing compute-audio IPC handlers");
      await setQuant({}, { preferredQuant: "MXFP4", experimentalFp4OptIn: true });
      await setConsent({}, { license: "CC-BY-4.0", accepted: true });

      const cfg2 = new ConfigStore(cfgPath);
      await cfg2.load();
      ipcHandlers.clear();
      registerComputeAudioIpc({
        deps: { config: cfg2 } as never,
        assertSettingsWindow: () => undefined,
        audioManager: new AudioRuntimeTierManager({ platform: "linux", wsl2Detected: true }),
      });
      const statusHandler = ipcHandlers.get(COMPUTE_AUDIO_IPC_CHANNELS.status);
      if (!statusHandler) throw new Error("Missing compute-audio status handler");
      const status = statusHandler({}) as {
        quant: { preferredQuant: string; experimentalFp4OptIn: boolean };
        audio: { snapshot: { consents: { ccBy40Accepted: boolean } } };
      };
      expect(status.quant.preferredQuant).toBe("MXFP4");
      expect(status.quant.experimentalFp4OptIn).toBe(true);
      expect(status.audio.snapshot.consents.ccBy40Accepted).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("N3: wires NightWatch enable toggle and keeps offline.autoDetectDefaultOff out of SettingsPatchSchema", () => {
    const nw = new NightWatchWatcher();
    nw.setEnabled(false);
    const res = nw.evaluateFrame({
      frameSeq: 1,
      timestampMs: 1000,
      roiHash: "abc",
      meanLumaDelta: 1,
      modalAlertScore: 0.99,
      targetMovedPx: 500,
      uiSettledMs: 1000,
      activeBrainReasoning: true,
      pendingHidAction: true,
      waitingForUiSettle: false,
    });
    expect(res.decision).toBe("Continue");

    const parsed = SettingsPatchSchema.safeParse({
      offline: { autoDetectDefaultOff: false },
    });
    if (parsed.success) {
      expect(
        (parsed.data as { offline?: { autoDetectDefaultOff?: boolean } }).offline
          ?.autoDetectDefaultOff,
      ).toBeUndefined();
    }
  });

  it("N3b: enforces byoGestureBeat2Ack in readStageEmbodimentConfig and stage:neural-loopback-infer", async () => {
    let hits = 0;
    const server = createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("Expected TCP server address");
    }
    const url = `http://127.0.0.1:${addr.port}/gesture`;
    const dir = await mkdtemp(join(tmpdir(), "wave-d-beat2-"));
    try {
      const cfg = new ConfigStore(join(dir, "config.json"));
      await cfg.update({
        handsOff: false,
        stage: {
          ...cfg.value.stage,
          neuralFaceGesture: true,
          byoGestureBeat2Ack: false,
          gestureLsmEndpoint: url,
        },
      });
      const embBlocked = readStageEmbodimentConfig({
        config: cfg,
        getDaemon: () => null,
        state: { cached: null, probePromise: null, latestNeural: null },
        ensureProbed: () => undefined,
      });
      expect(embBlocked.gestureEndpointUrl).toBe("");

      ipcHandlers.clear();
      registerDesktopIpc({
        config: cfg,
        fromMainWindow: () => true,
      } as never);
      const infer = ipcHandlers.get("stage:neural-loopback-infer");
      if (!infer) throw new Error("Missing stage:neural-loopback-infer handler");

      const denied = (await infer({}, "gesturelsm", '{"frames":1}')) as {
        ok: boolean;
        status: number;
        bodyJson: string;
      };
      expect(denied).toEqual({ ok: false, status: 403, bodyJson: "" });
      expect(hits).toBe(0);

      await cfg.update({
        stage: {
          ...cfg.value.stage,
          byoGestureBeat2Ack: true,
        },
      });
      const embAllowed = readStageEmbodimentConfig({
        config: cfg,
        getDaemon: () => null,
        state: { cached: null, probePromise: null, latestNeural: null },
        ensureProbed: () => undefined,
      });
      expect(embAllowed.gestureEndpointUrl).toBe(url);

      const allowed = (await infer({}, "gesturelsm", '{"frames":1}')) as {
        ok: boolean;
        status: number;
        bodyJson: string;
      };
      expect(allowed.ok).toBe(true);
      expect(allowed.status).toBe(200);
      expect(hits).toBe(1);
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("T1: honors ASTRA_STRICT_PERF_BUDGETS switch in perfBudget helper", () => {
    expect(typeof STRICT_PERF_BUDGETS).toBe("boolean");
    expectWithinPerfBudget(1, 50, "fast op");
  });

  it("D1-D4: exports NPU sentinel factory, documents Z3/Verus scope, splits Babylon out of Settings, and locks Electron fuses", () => {
    const client = createConfiguredNpuSentinelClient({
      kind: "llama-cpu-ternary",
      baseUrl: "http://127.0.0.1:18080",
    });
    expect(client.backend).toBe("llama-cpu-ternary");
    expect(typeof new Tier1SentinelPlane().attachConfiguredSidecar).toBe("function");

    const securityMd = readFileSync(join(ROOT, "SECURITY.md"), "utf8");
    expect(securityMd).toContain("Formal Verification Scope & Boundaries");
    expect(securityMd).toContain("does **not** prove");
    expect(securityMd).toContain("formalPolicySeam.ts");

    const claims = readFileSync(join(ROOT, "docs/CLAIMS.md"), "utf8");
    expect(claims).toContain("createConfiguredNpuSentinelClient");

    // Static import check: settings.ts must not statically pull @babylonjs
    const visited = new Set<string>();
    const hasStaticBabylon = (file: string): boolean => {
      if (visited.has(file) || !existsSync(file)) return false;
      visited.add(file);
      const src = readFileSync(file, "utf8");
      for (const m of src.matchAll(/^\s*import\s+(?!type\b)[\s\S]*?\bfrom\s+["']([^"']+)["']/gm)) {
        const spec = m[1];
        if (!spec) continue;
        if (spec.includes("babylon")) return true;
        if (spec.startsWith(".")) {
          const base = resolve(dirname(file), spec);
          const target = existsSync(base) ? base : `${base}.ts`;
          if (hasStaticBabylon(target)) return true;
        }
      }
      return false;
    };
    expect(hasStaticBabylon(join(ROOT, "src/renderer/src/settings.ts"))).toBe(false);

    const viteCfg = readFileSync(join(ROOT, "electron.vite.config.ts"), "utf8");
    expect((viteCfg.match(/minify:\s*true/g) ?? []).length).toBe(3);

    const builderYml = readFileSync(join(ROOT, "electron-builder.yml"), "utf8");
    expect(builderYml).toContain("afterPack: scripts/apply-electron-fuses.mjs");
    const fusesSrc = readFileSync(join(ROOT, "scripts/apply-electron-fuses.mjs"), "utf8");
    expect(statSync(join(ROOT, "scripts/apply-electron-fuses.mjs")).size).toBeGreaterThan(200);
    expect(fusesSrc).toContain("[FuseV1Options.RunAsNode]: true");
    expect(fusesSrc).toContain("[FuseV1Options.EnableCookieEncryption]: true");
    expect(fusesSrc).toContain("[FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false");
    expect(fusesSrc).toContain("[FuseV1Options.EnableNodeCliInspectArguments]: false");
    expect(fusesSrc).toContain("[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true");
    expect(fusesSrc).toContain("[FuseV1Options.OnlyLoadAppFromAsar]: true");
  });
});
