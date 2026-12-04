import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => {
  class MockBrowserWindow {
    webContents = {
      id: 99,
      send: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
    };
    isDestroyed(): boolean {
      return false;
    }
    removeMenu(): void {}
    once(): void {}
    on(): void {}
    show(): void {}
    focus(): void {}
    loadURL(): Promise<void> {
      return Promise.resolve();
    }
  }
  return {
    app: {
      isPackaged: false,
      getVersion: () => "1.0.0-e2e",
      getAppPath: () => process.cwd(),
      getPath: () => tmpdir(),
    },
    BrowserWindow: MockBrowserWindow,
    dialog: {
      showOpenDialog: vi.fn(),
      showSaveDialog: vi.fn(),
      showMessageBox: vi.fn(),
    },
    ipcMain: {
      handle: vi.fn(),
      on: vi.fn(),
    },
    shell: {
      showItemInFolder: vi.fn(),
    },
  };
});

import type { ToolHost } from "../../../src/core/agentTools.ts";
import {
  AntiCheatBoundaryError,
  AntiCheatBoundaryGuard,
  isForbiddenProcessMemoryPath,
} from "../../../src/core/antiCheatGuard.ts";
import { ConfigStore } from "../../../src/core/config.ts";
import { GameWatch } from "../../../src/core/gameWatch.ts";
import { Hands } from "../../../src/core/hands.ts";
import { createHandsTools } from "../../../src/core/handsTools.ts";
import { MemoryStore } from "../../../src/core/memory.ts";
import { TOOLS } from "../../../src/core/permissions.ts";
import type { PlatformAdapter } from "../../../src/core/platform/adapter.ts";
import {
  assertSupportBundleSafe,
  buildRedactedSupportBundle,
  collectMcpRedactionLists,
  formatSupportBundleJson,
  redactSupportText,
} from "../../../src/core/supportBundle.ts";
import { TraceKeeper } from "../../../src/core/trace.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import { createSettingsController } from "../../../src/main/settingsIpc.ts";
import { assertFileMode, assertNoSecretsInOutput } from "../helpers/assertions.ts";
import { createIsolatedE2eEnv, type IsolatedE2eEnv } from "./helpers/envIsolation.ts";

const activeEnvs: IsolatedE2eEnv[] = [];

async function makeIsolatedEnv(name: string): Promise<IsolatedE2eEnv> {
  const env = await createIsolatedE2eEnv(name);
  activeEnvs.push(env);
  return env;
}

function makeFakePlatformAdapter(
  windowApp: () => string,
  windowTitle: () => string,
  onInjected: (op: string) => void,
): PlatformAdapter {
  return {
    platform: "linux",
    windowManager: {
      layout: async () => ({
        width: 1920,
        height: 1080,
        windows: [
          {
            id: "win-1",
            app: windowApp(),
            title: windowTitle(),
            pid: 4242,
            active: true,
            minimized: false,
            fullScreen: true,
            dialog: false,
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
          },
        ],
      }),
      windowAt: async () => ({ id: "win-1", app: windowApp(), title: windowTitle() }),
      act: async () => true,
      lockScreen: async () => undefined,
    },
    accessibilityTree: {
      controls: async (target) => ({
        window: target.title,
        controls: [{ n: 1, kind: "button", name: "Play", rect: { x: 10, y: 10, width: 80, height: 30 } }],
        more: 0,
        text: ["Play"],
      }),
      press: async () => {
        onInjected("press");
        return { kind: "button", name: "Play" };
      },
      fill: async () => {
        onInjected("fill");
        return { field: "Search", now: "ok" };
      },
    },
    inputInjector: {
      pointer: async () => {
        onInjected("pointer");
      },
      keys: async () => {
        onInjected("keys");
      },
      type: async () => {
        onInjected("type");
      },
      scroll: async () => {
        onInjected("scroll");
      },
    },
    screenCapture: {
      captureWindow: async () => undefined,
      captureScreen: async () => undefined,
    },
    audioLoopback: {
      isAvailable: async () => false,
      listStreams: async () => [],
    },
    systemNotices: {
      isAvailable: async () => false,
    },
    gameDetector: {
      activeFullscreenGame: async () => null,
    },
  };
}

function makeToolHost(env: IsolatedE2eEnv, memory: MemoryStore, adapter: PlatformAdapter): ToolHost {
  let steps = 0;
  return {
    policy: () => ({
      workspace: env.workspaceDir,
      home: env.homeDir,
      privateDirs: [env.dataDir],
      ownApps: ["astra-navi-desktop"],
      windows: () => adapter.windowManager.layout().then((l) => l.windows),
    }),
    memory,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    ask: async () => true,
    step: () => {
      steps += 1;
      return steps;
    },
  };
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop();
    if (env) {
      await env.dispose();
    }
  }
});

describe("E2E-M1 F05: Anti-Cheat Game Mode Guard & Support Bundle Scrubbing", () => {
  it("[Tier 1][F05] enables virtual-HID lock across GameWatch and AntiCheatBoundaryGuard for EAC, BattlEye, and Vanguard", async () => {
    const env = await makeIsolatedEnv("f05-t1-protected-games");
    let currentGame: string | null = null;
    const guard = new AntiCheatBoundaryGuard();
    const watch = new GameWatch({
      file: join(env.dataDir, "play-log.json"),
      antiCheatGuard: guard,
      look: async () => currentGame,
    });
    env.onDispose(() => watch.stop());

    for (const [proc, expectedAc] of [
      ["EasyAntiCheat_EOS.exe", "Easy Anti-Cheat"],
      ["BEService.exe", "BattlEye"],
      ["VALORANT-Win64-Shipping.exe", "Riot Vanguard"],
    ] as const) {
      currentGame = proc;
      await watch.look();
      expect(guard.isVirtualHidLocked()).toBe(true);
      expect(watch.isVirtualHidLocked()).toBe(true);
      expect(guard.activeGame()?.antiCheat).toBe(expectedAc);
      const report = watch.complianceReport({});
      expect(report.compliant).toBe(true);
      expect(report.virtualHidLocked).toBe(true);

      currentGame = null;
      await watch.look();
      await watch.look();
    }
  });

  it("[Tier 1][F05] wires GameWatch AntiCheatBoundaryGuard into AstraDaemon and Reach to block synthetic HID input", async () => {
    const env = await makeIsolatedEnv("f05-t1-daemon-reach-wiring");
    const daemon = new AstraDaemon({
      dataDirOverride: env.dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    env.onDispose(() => daemon.stop());

    await env.scopedProcessEnv(() => daemon.start());

    const gameWatch = daemon.getGameWatch();
    const reach = daemon.getReach();
    expect(gameWatch).not.toBeNull();
    expect(reach).not.toBeNull();
    if (!gameWatch || !reach) return;

    gameWatch.antiCheatGuard().enterGame("VALORANT-Win64-Shipping.exe", { fullscreen: true });

    expect(gameWatch.isVirtualHidLocked()).toBe(true);
    expect(reach.hands.isVirtualHidLocked()).toBe(true);
    expect(reach.handsServices.antiCheatGuard).toBe(gameWatch.antiCheatGuard());

    await expect(reach.hands.pointer(0.5, 0.5)).rejects.toThrow(AntiCheatBoundaryError);
    await expect(reach.hands.keys(["ctrl", "c"])).rejects.toThrow(AntiCheatBoundaryError);
    await expect(reach.hands.scroll(3)).rejects.toThrow(AntiCheatBoundaryError);

    gameWatch.antiCheatGuard().exitGame();
    expect(reach.hands.isVirtualHidLocked()).toBe(false);
  });

  it("[Tier 1][F05] blocks input while protected game runs and resumes synthetic input cleanly on game exit", async () => {
    const env = await makeIsolatedEnv("f05-t1-resume-on-exit");
    const guard = new AntiCheatBoundaryGuard();
    const injectedOps: string[] = [];
    const adapter = makeFakePlatformAdapter(
      () => "notepad",
      () => "Untitled - Notepad",
      (op) => injectedOps.push(op),
    );
    const hands = new Hands({
      script: join(env.tmpDir, "unused-hands.py"),
      adapter,
      antiCheatGuard: guard,
    });

    let currentGame: string | null = "EasyAntiCheat_EOS.exe";
    let nowMs = 1_700_000_000_000;
    const watch = new GameWatch({
      file: join(env.dataDir, "play-log.json"),
      antiCheatGuard: guard,
      look: async () => currentGame,
      now: () => new Date(nowMs),
    });
    env.onDispose(() => watch.stop());

    await watch.look();
    nowMs += 30_000;
    await watch.look();
    expect(hands.isVirtualHidLocked()).toBe(true);

    await expect(hands.pointer(0.4, 0.6)).rejects.toThrow(AntiCheatBoundaryError);
    await expect(hands.keys(["enter"])).rejects.toThrow(AntiCheatBoundaryError);
    expect(injectedOps).toEqual([]);

    currentGame = null;
    nowMs += 30_000;
    await watch.look();
    nowMs += 30_000;
    await watch.look();
    expect(hands.isVirtualHidLocked()).toBe(false);

    await hands.pointer(0.4, 0.6);
    await hands.keys(["enter"]);
    expect(injectedOps).toEqual(["pointer", "keys"]);
  });

  it("[Tier 1][F05] exports support bundles passing assertSupportBundleSafe and 0o600 permissions", async () => {
    const env = await makeIsolatedEnv("f05-t1-bundle-perms-and-safe");
    const config = new ConfigStore(join(env.dataDir, "config.json"));
    await config.load();
    await config.update({
      search: {
        searxngUrl: "https://search.internal.lan:8443",
        braveApiKey: "BSA-super-secret-brave-key-12345",
        braveMonthlyLimit: 500,
      },
      inference: {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "https://llm.internal.lan/v1",
        model: "qwen3.5",
        apiKey: "sk-inference-secret-key-9876543210",
      },
    });
    const memory = new MemoryStore(join(env.dataDir, "memory.json"));
    await memory.load();

    const controller = createSettingsController({
      appOrigin: "app://astra-navi",
      config,
      engine: () => null,
      memoryStore: () => memory,
      archive: () => null,
      traces: new TraceKeeper(10),
      noticeWatch: () => null,
      initiative: () => null,
      reach: () => null,
      searchBudget: () => null,
      designedVoices: () => [],
      fullVoiceReady: () => false,
      createVoice: async () => undefined,
      chooseBrain: () => undefined,
      chooseLean: () => undefined,
      chooseLanguage: () => undefined,
      chooseVoice: () => undefined,
      setHandsOff: async () => undefined,
      forgetConversations: async () => undefined,
      showLearned: async () => undefined,
      showActions: async () => undefined,
      showSelfCheck: async () => undefined,
      recentErrors: () => [
        "Brave failed with BSA-super-secret-brave-key-12345",
        "Inference failed with sk-inference-secret-key-9876543210",
      ],
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
    });

    const exported = await env.scopedProcessEnv(() => controller.exportSupportBundle());
    await assertFileMode(exported.path, 0o600);
    const jsonText = await readFile(exported.path, "utf8");
    assertSupportBundleSafe(jsonText);
    assertNoSecretsInOutput(jsonText, [
      "BSA-super-secret-brave-key-12345",
      "sk-inference-secret-key-9876543210",
    ]);
  });

  it("[Tier 1][F05] scrubs all provider API keys (openai, anthropic, gemini) from exported support bundles", async () => {
    const env = await makeIsolatedEnv("f05-t1-provider-keys-scrubbed");
    const openaiKey = "openai-custom-provider-key-alpha-9988";
    const anthropicKey = "anthropic-custom-provider-key-beta-7766";
    const geminiKey = "gemini-custom-provider-key-gamma-5544";

    const config = new ConfigStore(join(env.dataDir, "config.json"));
    await config.load();
    await config.update({
      providers: {
        openai: { enabled: false, baseUrl: "https://api.openai.com/v1", model: "gpt-4.1", apiKey: openaiKey },
        anthropic: { enabled: false, baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4-5", apiKey: anthropicKey },
        gemini: {
          enabled: false,
          baseUrl: "https://generativelanguage.googleapis.com",
          model: "gemini-2.5-flash",
          apiKey: geminiKey,
        },
      },
    });
    const memory = new MemoryStore(join(env.dataDir, "memory.json"));
    await memory.load();

    const controller = createSettingsController({
      appOrigin: "app://astra-navi",
      config,
      engine: () => null,
      memoryStore: () => memory,
      archive: () => null,
      traces: new TraceKeeper(10),
      noticeWatch: () => null,
      initiative: () => null,
      reach: () => null,
      searchBudget: () => null,
      designedVoices: () => [],
      fullVoiceReady: () => false,
      createVoice: async () => undefined,
      chooseBrain: () => undefined,
      chooseLean: () => undefined,
      chooseLanguage: () => undefined,
      chooseVoice: () => undefined,
      setHandsOff: async () => undefined,
      forgetConversations: async () => undefined,
      showLearned: async () => undefined,
      showActions: async () => undefined,
      showSelfCheck: async () => undefined,
      recentErrors: () => [
        `OpenAI error with key ${openaiKey}`,
        `Anthropic error with key ${anthropicKey}`,
        `Gemini error with key ${geminiKey}`,
      ],
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
    });

    const exported = await env.scopedProcessEnv(() => controller.exportSupportBundle());
    const jsonText = await readFile(exported.path, "utf8");
    assertSupportBundleSafe(jsonText);
    expect(jsonText).not.toContain(openaiKey);
    expect(jsonText).not.toContain(anthropicKey);
    expect(jsonText).not.toContain(geminiKey);
    assertNoSecretsInOutput(jsonText, [openaiKey, anthropicKey, geminiKey]);
  });

  it("[Tier 2][F05] fails closed with AntiCheatBoundaryError across createHandsTools and Hands when locked or targeting protected games", async () => {
    const env = await makeIsolatedEnv("f05-t2-hands-tools-fail-closed");
    const memory = new MemoryStore(join(env.dataDir, "memory.json"));
    await memory.load();

    const guard = new AntiCheatBoundaryGuard();
    const injectedOps: string[] = [];
    let currentApp = "VALORANT-Win64-Shipping.exe";
    let currentTitle = "VALORANT";
    const adapter = makeFakePlatformAdapter(
      () => currentApp,
      () => currentTitle,
      (op) => injectedOps.push(op),
    );
    const hands = new Hands({
      script: join(env.tmpDir, "unused-hands.py"),
      adapter,
      antiCheatGuard: guard,
    });
    const tools = createHandsTools(makeToolHost(env, memory, adapter), {
      hands,
      adapter,
      antiCheatGuard: guard,
      scriptDir: env.tmpDir,
      ownApps: ["astra-navi-desktop"],
    });
    const operate = tools[TOOLS.operate];
    if (!operate) throw new Error("Expected operate tool");

    // 1. Even before enterGame(), targeting a protected game window must fail closed
    const clickRes = await operate.handler({
      action: "click",
      window: "VALORANT",
      name: "Play",
    });
    expect(clickRes).toMatch(/anti-cheat|virtual-hid|blocked|refused/i);

    const typeRes = await operate.handler({
      action: "type",
      window: "VALORANT",
      text: "hello",
    });
    expect(typeRes).toMatch(/anti-cheat|virtual-hid|blocked|refused/i);

    const keyRes = await operate.handler({
      action: "key",
      window: "VALORANT",
      keys: "enter",
    });
    expect(keyRes).toMatch(/anti-cheat|virtual-hid|blocked|refused/i);

    // 2. While guard lock is active, even a non-game window cannot receive synthetic input
    currentApp = "notepad";
    currentTitle = "Notes";
    guard.enterGame("BEService.exe", { fullscreen: true });

    await expect(hands.press({ pid: 4242, title: "Notes" }, { name: "Save" })).rejects.toThrow(
      AntiCheatBoundaryError,
    );
    await expect(hands.fill({ pid: 4242, title: "Notes" }, { name: "Search" }, "x")).rejects.toThrow(
      AntiCheatBoundaryError,
    );
    await expect(hands.pointer(0.5, 0.5)).rejects.toThrow(AntiCheatBoundaryError);
    await expect(hands.scroll(2)).rejects.toThrow(AntiCheatBoundaryError);
    await expect(hands.keys(["ctrl", "s"])).rejects.toThrow(AntiCheatBoundaryError);

    expect(injectedOps).toEqual([]);
    expect(guard.verifyCompliance({}).counters.virtualHidAttemptsBlocked).toBeGreaterThanOrEqual(8);
  });

  it("[Tier 2][F05] blocks forbidden process memory paths including /proc/<pid>/mem and Windows \\Device\\PhysicalMemory", async () => {
    const env = await makeIsolatedEnv("f05-t2-forbidden-mem-paths");
    expect(env.dataDir.length).toBeGreaterThan(0);

    const forbiddenPaths = [
      "/proc/self/mem",
      "/proc/12345/mem",
      "/proc/self/maps",
      "/proc/999/environ",
      "/dev/mem",
      "/dev/kmem",
      "\\\\.\\PhysicalDrive0",
      "\\\\.\\GLOBALROOT\\Device\\HarddiskVolume1",
      "\\Device\\PhysicalMemory",
    ];

    for (const p of forbiddenPaths) {
      expect(isForbiddenProcessMemoryPath(p)).toBe(true);
    }

    expect(isForbiddenProcessMemoryPath("/home/user/notes.txt")).toBe(false);

    const guard = new AntiCheatBoundaryGuard();
    expect(() => guard.assertNoMemoryRead("\\Device\\PhysicalMemory")).toThrow(AntiCheatBoundaryError);
    expect(() => guard.assertNoDllInjection("dxgi.dll")).toThrow(AntiCheatBoundaryError);
    expect(guard.verifyCompliance({}).counters.memoryReadAttemptsBlocked).toBe(1);
    expect(guard.verifyCompliance({}).counters.dllInjectionAttemptsBlocked).toBe(1);
  });

  it("[Tier 2][F05] scrubs short (<6 char) and all-digit secrets and MCP env secrets without mangling benign prose", async () => {
    const env = await makeIsolatedEnv("f05-t2-short-digit-mcp-scrub");
    expect(env.dataDir.length).toBeGreaterThan(0);

    const mcpLists = collectMcpRedactionLists([
      {
        headers: { Authorization: "Bearer mcp-header-secret-9999" },
        env: {
          API_PIN: "4829",
          SHORT_KEY: "k9x",
          NAS_HOST: "pve",
          PORT: "8080",
          LOG_LEVEL: "info",
        },
      },
    ]);

    expect(mcpLists.credentials).toContain("4829");
    expect(mcpLists.credentials).toContain("k9x");
    expect(mcpLists.identifiers).toContain("pve");
    expect(mcpLists.credentials).not.toContain("8080");
    expect(mcpLists.credentials).not.toContain("info");

    const bundle = buildRedactedSupportBundle({
      appVersion: "1.0.0",
      edition: "core",
      platform: "linux",
      arch: "x64",
      nodeVersion: process.versions.node,
      recentErrors: [
        "Failed connecting to pve with PIN 4829 and key k9x; true info status preserved",
      ],
      credentialLiterals: mcpLists.credentials,
      extraSecretLiterals: mcpLists.identifiers,
    });

    const json = formatSupportBundleJson(bundle);
    expect(json).not.toContain("4829");
    expect(json).not.toContain("k9x");
    expect(json).not.toContain("pve");
    expect(json).toContain("true info status preserved");
  });

  it("[Tier 2][F05] applies longest-first whole-token matching in support bundle redaction", async () => {
    const env = await makeIsolatedEnv("f05-t2-longest-first-whole-token");
    expect(env.dataDir.length).toBeGreaterThan(0);

    const res = redactSupportText(
      "Connected to nas.tail1234.ts.net and nas, while nasty bananas stayed intact.",
      ["nas", "nas.tail1234.ts.net"],
      [],
    );

    expect(res.text).toContain("Connected to [redacted] and [redacted], while nasty bananas stayed intact.");
    expect(res.text).not.toContain(".tail1234.ts.net");
    expect(res.text).toContain("nasty");
    expect(res.text).toContain("bananas");
  });

  it("[Tier 2][F05] assertSupportBundleSafe rejects leaked key patterns, PEM blocks, and forbidden fields", async () => {
    const env = await makeIsolatedEnv("f05-t2-assert-bundle-safe-rejects");
    expect(env.dataDir.length).toBeGreaterThan(0);

    const unsafePayloads = [
      JSON.stringify({ schemaVersion: 1, conversations: ["secret chat"] }),
      JSON.stringify({ schemaVersion: 1, braveApiKey: "abc" }),
      JSON.stringify({ schemaVersion: 1, recentErrors: ["sk-proj-1234567890abcdefghij"] }),
      JSON.stringify({ schemaVersion: 1, recentErrors: ["AIzaSyDummyGoogleApiKey1234567890"] }),
      JSON.stringify({ schemaVersion: 1, recentErrors: ["AKIAIOSFODNN7EXAMPLE"] }),
      JSON.stringify({ schemaVersion: 1, recentErrors: ["-----BEGIN RSA PRIVATE KEY-----"] }),
    ];

    for (const payload of unsafePayloads) {
      expect(() => assertSupportBundleSafe(payload)).toThrow(/Unsafe support bundle/i);
    }

    const cleanBundle = buildRedactedSupportBundle({
      appVersion: "1.0.0",
      edition: "core",
      platform: "linux",
      arch: "x64",
      nodeVersion: process.versions.node,
      recentErrors: [
        "Error with AIzaSyDummyGoogleApiKey1234567890 and AKIAIOSFODNN7EXAMPLE and sk-proj-1234567890abcdefghij",
      ],
    });
    const cleanJson = formatSupportBundleJson(cleanBundle);
    expect(() => assertSupportBundleSafe(cleanJson)).not.toThrow();
  });
});
