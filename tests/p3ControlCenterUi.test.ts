import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DoctorReport } from "../src/core/doctorFix.ts";
import type { ShownTrace } from "../src/core/trace.ts";
import type { DailyRitualsStatusView, SettingsBridge, SettingsPatch, SettingsView } from "../src/shared/settings.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const ROOT = resolve(import.meta.dirname, "..");
const SETTINGS_HTML = readFileSync(join(ROOT, "src/renderer/settings.html"), "utf8");

interface DomSandbox {
  window: Window;
  cleanup: () => void;
}

function createHappyDomSandbox(): DomSandbox {
  const win = new Window({ url: "http://127.0.0.1/settings.html" });
  const target = globalThis as Record<string, unknown>;
  const keys = ["window", "document", "Event"] as const;
  const saved = keys.map((key) => ({
    key,
    had: Object.prototype.hasOwnProperty.call(target, key),
    value: target[key],
  }));
  target["window"] = win;
  target["document"] = win.document;
  target["Event"] = win.Event;
  return {
    window: win,
    cleanup: () => {
      for (const entry of saved) {
        if (entry.had) target[entry.key] = entry.value;
        else Reflect.deleteProperty(target, entry.key);
      }
      void win.happyDOM.close();
    },
  };
}

function makeMinimalSettingsView(overrides: Partial<SettingsView> = {}): SettingsView {
  return {
    brain: "standard",
    brainOnItsWay: null,
    brains: [{ id: "standard", label: "Standard (9B)" }],
    language: "en",
    languages: [{ code: "en", label: "English" }],
    voiceEngine: "light",
    voiceDesign: "",
    voices: [],
    designedVoicesReady: false,
    speed: 1,
    speak: "when-spoken-to",
    alwaysListening: false,
    needsName: false,
    otherNames: [],
    vocabulary: [],
    lookWithoutAsking: false,
    handsOff: false,
    keepConversations: true,
    pastExchanges: 3,
    notes: 2,
    doNotDisturb: false,
    morningBriefing: false,
    startAtLogin: false,
    idleUnloadMinutes: 15,
    thinkingTokens: 0,
    yieldToGames: true,
    quietInGames: true,
    leanMemory: false,
    fittingTools: true,
    keepTraces: false,
    searxngUrl: "",
    hasBraveKey: false,
    braveUsed: 0,
    braveMonthlyLimit: 0,
    daysTogether: 12,
    watch: false,
    watchSkip: [],
    hearPc: false,
    readNotices: false,
    noticesSkip: [],
    calendars: [],
    headsUpMinutes: 10,
    workInPrograms: false,
    hands: null,
    station: { on: false, port: 47821, addresses: [], fingerprint: null, devices: [], firewall: null },
    stationAccount: { set: false, username: null, changedAt: null, resetAsked: null },
    phoneLink: false,
    pingPhone: false,
    machines: [],
    mcpServers: [],
    character: {
      userAddress: "Captain",
      displayName: "Astra",
      greetingStyle: "warm",
      traits: [],
      speakInThirdPerson: false,
      bio: "",
      source: "default",
      sourceName: "Default",
      characterBundle: null,
      importedPersona: null,
    },
    vision: {
      nativeVision: false,
      llamaServerPath: "",
      visionEndpoint: "",
      available: false,
      mode: "unavailable",
      mmprojReady: false,
      mmprojFileName: null,
      mmprojSizeBytes: null,
      binaryFound: false,
      reason: "off",
    },
    inference: {
      provider: "local",
      preset: "ollama",
      baseUrl: "",
      model: "",
      hasApiKey: false,
      scope: "local-gguf",
      host: null,
      leavesMachine: false,
      label: "Local GGUF",
    },
    canAskPassword: false,
    onboardingComplete: true,
    advancedSettings: false,
    appearance: "dark",
    textSize: 100,
    windowMode: "floating",
    lowPowerStage: false,
    stageFullFrameRate: false,
    webcamPresence: false,
    hologramMode: false,
    windowPerching: false,
    goWhereSheWorks: true,
    liveSubtitles: {
      enabled: false,
      mode: "ja-en",
      dualLine: true,
      includeMicInCalls: false,
      callsTranslateToEnglish: false,
      fadeSeconds: 6,
    },
    webcamPresenceStatus: {
      enabled: false,
      state: "off",
      detail: "Off (RAM-only — zero frames written to disk or uploaded).",
      present: false,
      pauseReason: null,
    },
    hotkeys: {
      pushToTalk: "Ctrl+Space",
      summonHide: "Alt+Space",
      clickThrough: "Alt+C",
      markSelection: "Alt+Shift+M",
      dismissMarks: "",
    },
    listeners: {
      localApi: {
        enabled: false,
        running: false,
        host: "127.0.0.1",
        port: 0,
        baseUrl: null,
        hasToken: false,
        error: null,
        allowedNamespaces: [],
        allowedVisibilities: [],
      },
      mcpServer: {
        enabled: false,
        running: false,
        host: "127.0.0.1",
        port: 0,
        baseUrl: null,
        hasToken: false,
        error: null,
        transport: "http",
        allowedNamespaces: [],
        allowedVisibilities: [],
      },
      a2a: {
        enabled: false,
        running: false,
        host: "127.0.0.1",
        port: 0,
        baseUrl: null,
        hasToken: false,
        error: null,
        allowPublicRelay: false,
      },
      wyoming: {
        enabled: false,
        running: false,
        host: "127.0.0.1",
        port: 0,
        baseUrl: null,
        hasToken: false,
        error: null,
      },
    },
    connectors: [],
    tier10: {
      workerMesh: false,
      modelCascade: false,
      loraSubAgents: false,
      predictivePrewarm: false,
      pushEvents: false,
      hardwareTelemetry: false,
      sessionContinuity: false,
      causalDryRun: false,
      skillCompiler: false,
      microSandbox: false,
      episodicCalibration: false,
      attentionArbiter: true,
      nightlyHygiene: false,
      fullDuplexVoice: false,
      phonemeVisemes: false,
      selfDistillation: false,
      signedPlugins: false,
      nativeMultimodal: false,
      householdIsolation: false,
      stationFederation: false,
    },
    ...overrides,
  };
}

function makeMockBridge(overrides: Partial<SettingsBridge> = {}): {
  bridge: SettingsBridge;
  savedPatches: SettingsPatch[];
} {
  const savedPatches: SettingsPatch[] = [];
  let currentView = makeMinimalSettingsView();
  const bridge = {
    load: vi.fn(async () => currentView),
    save: vi.fn(async (patch: SettingsPatch) => {
      savedPatches.push(patch);
      currentView = {
        ...currentView,
        ...(patch.handsOff !== undefined ? { handsOff: patch.handsOff } : {}),
        ...(patch.webcamPresence !== undefined ? { webcamPresence: patch.webcamPresence } : {}),
        ...(patch.hologramMode !== undefined ? { hologramMode: patch.hologramMode } : {}),
        ...(patch.liveSubtitles !== undefined
          ? {
              liveSubtitles: {
                ...(currentView.liveSubtitles ?? {
                  enabled: false,
                  mode: "ja-en",
                  dualLine: true,
                  includeMicInCalls: false,
                  callsTranslateToEnglish: false,
                  fadeSeconds: 6,
                }),
                ...patch.liveSubtitles,
              },
            }
          : {}),
        ...(patch.tier10 !== undefined
          ? { tier10: { ...currentView.tier10, ...patch.tier10 } }
          : {}),
      };
      return currentView;
    }),
    traces: vi.fn(async (): Promise<ShownTrace[]> => []),
    listStories: vi.fn(async () => ({ stories: [], readable: true })),
    getDailyRituals: vi.fn(async (): Promise<DailyRitualsStatusView> => ({
      config: {
        morningHelloEnabled: false,
        eodWrapUpEnabled: false,
        milestoneCallbacksEnabled: false,
        gameLullBanterEnabled: false,
        morningWindow: { startHour: 6, endHour: 12 },
        eodWindow: { startHour: 17, endHour: 23 },
        gameBanterCooldownMs: 900_000,
        maxBanterPerSession: 3,
      },
      scrapbook: [],
      daysTogether: 12,
      openLoopsCount: 1,
    })),
    deleteScrapbookEntry: vi.fn(async () => ({
      deleted: true,
      view: {
        config: {
          morningHelloEnabled: false,
          eodWrapUpEnabled: false,
          milestoneCallbacksEnabled: false,
          gameLullBanterEnabled: false,
          morningWindow: { startHour: 6, endHour: 12 },
          eodWindow: { startHour: 17, endHour: 23 },
          gameBanterCooldownMs: 900_000,
          maxBanterPerSession: 3,
        },
        scrapbook: [],
        daysTogether: 12,
        openLoopsCount: 1,
      },
    })),
    forgetEpisodicToday: vi.fn(async () => ({
      deleted: 4,
      sinceIso: "2026-12-07T00:00:00.000Z",
    })),
    forgetEpisodicLastHour: vi.fn(async () => ({
      deleted: 1,
      sinceIso: "2026-12-07T18:00:00.000Z",
    })),
    getDoctorStatus: vi.fn(async (): Promise<DoctorReport> => ({
      version: 1,
      checkedAt: "2026-12-07T19:00:00.000Z",
      dataDir: "/tmp/astra",
      modelsDir: "/tmp/astra/models",
      fixMode: false,
      ok: true,
      summary: { ok: 8, warn: 1, error: 0, fixed: 0, manualActionRequired: 0 },
      findings: [
        {
          id: "orphan-model-parts",
          title: "Orphan model .part downloads",
          severity: "warn",
          summary: "1 stale .part file found",
          fixable: true,
          fixed: false,
        },
      ],
    })),
    ...overrides,
  } as unknown as SettingsBridge;
  return { bridge, savedPatches };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
}

let activeSettingsPage: SettingsPage | null = null;
let activeSandbox: DomSandbox | null = null;

afterEach(async () => {
  if (activeSettingsPage) {
    const closing = activeSettingsPage;
    activeSettingsPage = null;
    await closing.close();
  }
  if (activeSandbox) {
    activeSandbox.cleanup();
    activeSandbox = null;
  }
});

describe("Phase 3 Control Center UIs — anchors, DOM safety, panels, and lock/offline resilience", () => {
  it("reserves all 3 new mount anchors with data-mount-owner and preserves existing anchors & HTML invariants", async () => {
    expect(SETTINGS_HTML).toContain(
      'id="cloud-cascade-root" class="cc-mount-anchor" data-mount-owner="p3-control-center-phase2-ui"',
    );
    expect(SETTINGS_HTML).toContain(
      'id="agency-controls-root" class="cc-mount-anchor" data-mount-owner="p3-control-center-phase2-ui"',
    );
    expect(SETTINGS_HTML).toContain(
      'id="scrapbook-timeline-root" class="cc-mount-anchor" data-mount-owner="p3-control-center-phase2-ui"',
    );

    // Preserve existing anchors & wording
    for (const preserved of [
      'id="turn-xray-root"',
      'id="doctor-status-root"',
      'id="audio-calibration-root"',
      'id="wasm-community-keys-root"',
      'id="mcp-directory-root"',
      'id="tailscale-mesh-wizard-root"',
      'id="daily-rituals-root"',
      'id="anpack-importer-root"',
      'id="memory-forget-quick-root"',
      'id="safety-grants-undo-root"',
    ]) {
      expect(SETTINGS_HTML).toContain(preserved);
    }
    expect(SETTINGS_HTML).toMatch(/linux[- ]only/i);

    const tabsMod = (await import(
      /* @vite-ignore */ join(ROOT, "src/renderer/src/settings/controlCenterTabs.ts")
    )) as {
      resolveTabForSection: (sectionId: string) => string | null;
    };
    const { document: page } = new Window();
    page.documentElement.innerHTML = SETTINGS_HTML;
    const pageOf = (anchor: string): string | null =>
      tabsMod.resolveTabForSection(page.getElementById(anchor)?.closest("main > .panel")?.id ?? "");
    expect(pageOf("cloud-cascade-root")).toBe("engine");
    expect(pageOf("agency-controls-root")).toBe("rules");
    expect(pageOf("scrapbook-timeline-root")).toBe("memory");
    expect(pageOf("turn-xray-root")).toBe("developer");
    expect(pageOf("doctor-status-root")).toBe("developer");
  });

  it("contains zero unsafe HTML sinks across every Phase 3 Settings UI module", () => {
    const files = [
      "src/renderer/src/settings/cloudCascadePanel.ts",
      "src/renderer/src/settings/agencyControlsPanel.ts",
      "src/renderer/src/settings/scrapbookTimelinePanel.ts",
      "src/renderer/src/settings/turnXrayPanel.ts",
    ];
    const forbidden = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
    for (const rel of files) {
      const source = readFileSync(join(ROOT, rel), "utf8");
      expect(forbidden.test(source), `Forbidden HTML sink found in ${rel}`).toBe(false);
    }
  });

  it("mounts Cloud Profile Card, CascadeController, and ManagedLlamaServerBackend with XSS escaping & lock safety", async () => {
    activeSandbox = createHappyDomSandbox();
    const root = activeSandbox.window.document.createElement("div");
    activeSandbox.window.document.body.append(root);

    const mod = (await import(
      /* @vite-ignore */ join(ROOT, "src/renderer/src/settings/cloudCascadePanel.ts")
    )) as {
      mountCloudCascadePanel: (
        rootEl: unknown,
        bridge: SettingsBridge,
        opts?: Record<string, unknown>,
      ) => {
        syncView: (v: SettingsView) => void;
        refresh: () => Promise<void>;
        unmount: () => void;
      };
    };

    const { bridge, savedPatches } = makeMockBridge();
    const xssPayload = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
    const cardGet = vi.fn(async () => ({
      state: {
        version: 1 as const,
        enabled: false,
        fields: {
          displayName: xssPayload,
          tonePreferences: "Concise",
          displayPreferences: "24h time",
          staticBio: "Systems engineer",
        },
        origin: "manual_owner_input" as const,
        updatedAt: "2026-12-07T18:00:00.000Z",
      },
      preview: {
        enabled: false,
        hasContent: true,
        rawText: xssPayload,
        scrubbedText: xssPayload,
        scrubbedBytes: xssPayload.length,
        scrubbedSha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
        redactionsApplied: false,
        exclusionBlocked: false,
        exclusionReason: null,
        fields: {
          displayName: xssPayload,
          tonePreferences: "Concise",
          displayPreferences: "24h time",
          staticBio: "Systems engineer",
        },
      },
    }));
    const cardSet = vi.fn(async (input: Record<string, unknown>) => ({
      state: {
        version: 1 as const,
        enabled: Boolean(input["enabled"]),
        fields: {
          displayName: String(input["displayName"] ?? ""),
          tonePreferences: String(input["tonePreferences"] ?? ""),
          displayPreferences: String(input["displayPreferences"] ?? ""),
          staticBio: String(input["staticBio"] ?? ""),
        },
        origin: "manual_owner_input" as const,
        updatedAt: "2026-12-07T19:00:00.000Z",
      },
      preview: null,
    }));
    const cardClear = vi.fn(async () => ({
      state: {
        version: 1 as const,
        enabled: false,
        fields: { displayName: "", tonePreferences: "", displayPreferences: "", staticBio: "" },
        origin: "manual_owner_input" as const,
        updatedAt: null,
      },
      preview: null,
    }));
    const cascadeConfigure = vi.fn(async (cfg: Record<string, unknown>) => ({
      enabled: Boolean(cfg["enabled"]),
      mode: String(cfg["mode"] ?? "small-to-large"),
      confidenceThreshold: Number(cfg["confidenceThreshold"] ?? 0.72),
      vramGuardActive: true,
      stats: {
        evaluatedTurns: 14,
        escalatedTurns: 2,
        blockedByVramGuard: 1,
        blockedByPolicy: 0,
        lastReasons: ["multi_step"],
        lastVramGuardReason: "<=16GB VRAM",
      },
    }));
    const llamaConfigure = vi.fn(async (cfg: { enabled: boolean }) => ({
      enabled: cfg.enabled,
      running: cfg.enabled,
      available: true,
      host: "127.0.0.1" as const,
      port: 18080,
      endpoint: "http://127.0.0.1:18080",
      binaryPath: "/usr/bin/llama-server",
      modelPath: "/models/35b.gguf",
      modelId: "qwen3.5-35b-a3b",
      mmprojPath: "/models/mmproj.gguf",
      unifiedVisionActive: true,
      estimatedCudaContextSavedMb: 400,
      gpuLayers: "99",
      mtpEnabled: true,
      cpuMoeLayers: 12,
      lastError: null,
    }));

    const handle = mod.mountCloudCascadePanel(root, bridge, {
      autoLoad: false,
      cloudProfileCard: { get: cardGet, set: cardSet, clear: cardClear },
      getCostAuditSummary: async () => ({
        offMachineCalls: 3,
        blockedCalls: 2,
        estimatedCostUsd: 0.0125,
        cloudProfileCardDisclosures: 1,
        sessionReadLocalOnly: true,
        sessionLocalOnlyReason: "memory recall",
      }),
      cascade: {
        getStatus: async () => ({
          enabled: false,
          mode: "local-only",
          confidenceThreshold: 0.72,
          stats: null,
        }),
        configure: cascadeConfigure,
      },
      managedLlamaServer: {
        getStatus: async () => null,
        configure: llamaConfigure,
      },
    });

    // Zero fetch on boot when autoLoad: false
    expect(cardGet).not.toHaveBeenCalled();

    // Hydrate VRAM envelope (24 GB workstation)
    handle.syncView(
      makeMinimalSettingsView({
        vramRecommendation: {
          recommendation: {
            tier: "24gb",
            effectiveProfile: "24gb",
            recommendedBrain: "large",
            recommendedQuantization: "Q4_K_M",
            maxContextSize: 16384,
            recommendedConcurrency: 1,
            voiceBackend: "kokoro-cpu",
            allowExpressiveGpuTts: true,
            allowDedicatedVisionModel: true,
            reason: "24 GB GPU",
          },
          snapshot: {
            totalVramBytes: 24 * 1024 ** 3,
            allocatedVramBytes: 6 * 1024 ** 3,
            freeVramBytes: 18 * 1024 ** 3,
            totalRamBytes: 64 * 1024 ** 3,
            allocatedRamBytes: 8 * 1024 ** 3,
            cpuRamCapBytes: 32 * 1024 ** 3,
            activeTier: "24gb",
            activeSlots: [],
          },
          profileSetting: "auto",
        } as unknown as SettingsView["vramRecommendation"],
      }),
    );

    expect(root.textContent).toContain("24.0 GB");
    expect(root.textContent).toContain("Eligible for 24-32 GB+ unified LLM + Vision");

    // Refresh loads card + CostAuditLog + sessionReadLocalOnly badge and escapes XSS safely
    await handle.refresh();
    expect(cardGet).toHaveBeenCalledTimes(1);
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(root.textContent).toContain(xssPayload);
    expect(root.textContent).toContain("sessionReadLocalOnly: BLOCKED");
    expect(root.textContent).toContain("CostAuditLog: 3 off-machine call(s), 2 blocked");

    // Save Cloud Profile Card
    const enableBox = root.querySelector("#cc-p3-cloud-card-enabled") as unknown as {
      checked: boolean;
      disabled: boolean;
      dispatchEvent: (e: unknown) => void;
    };
    const nameInput = root.querySelector("#cc-p3-cloud-display-name") as unknown as {
      value: string;
    };
    enableBox.checked = true;
    nameInput.value = "Captain Nova";
    const form = root.querySelector("form");
    expect(form).not.toBeNull();
    form?.dispatchEvent(new activeSandbox.window.Event("submit", { cancelable: true }));
    await flushMicrotasks();
    expect(cardSet).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, displayName: "Captain Nova" }),
    );

    // Clear Cloud Profile Card
    const clearBtn = root.querySelector("#cc-p3-cloud-card-clear");
    expect(clearBtn).not.toBeNull();
    clearBtn?.dispatchEvent(new activeSandbox.window.Event("click"));
    await flushMicrotasks();
    expect(cardClear).toHaveBeenCalledTimes(1);
    expect(enableBox.checked).toBe(false);

    // Switch Cascade mode to Game-Mode LAN failover
    const modeSel = root.querySelector("#cc-p3-cascade-mode") as unknown as {
      value: string;
      dispatchEvent: (e: unknown) => void;
    };
    modeSel.value = "game-mode-lan-failover";
    modeSel.dispatchEvent(new activeSandbox.window.Event("change"));
    await flushMicrotasks();
    expect(savedPatches).toContainEqual({ tier10: { modelCascade: true } });
    expect(cascadeConfigure).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, mode: "game-mode-lan-failover" }),
    );

    // Toggle Managed loopback llama-server
    const llamaBox = root.querySelector("#cc-p3-managed-llama-enabled") as unknown as {
      checked: boolean;
      dispatchEvent: (e: unknown) => void;
    };
    llamaBox.checked = true;
    llamaBox.dispatchEvent(new activeSandbox.window.Event("change"));
    await flushMicrotasks();
    expect(llamaConfigure).toHaveBeenCalledWith({ enabled: true });
    expect(root.textContent).toContain("127.0.0.1:18080");
    expect(root.textContent).toContain("Saved ~400 MiB CUDA");

    // Lock fail-closed safety: locked encryption disables Save/Clear/Toggles and refuses submits
    handle.syncView(
      makeMinimalSettingsView({
        encryption: {
          locked: true,
          available: true,
          mode: "passphrase",
          reason: "Locked",
          ciphertextDetected: true,
          existingCiphertextFiles: ["config.enc"],
          recoveryEnvelopeConfigured: true,
          canRevealRecoveryKey: false,
          canSetRecoveryPassphrase: false,
          message: null,
        },
      }),
    );
    expect(enableBox.disabled).toBe(true);
    expect(root.textContent).toContain("sessionReadLocalOnly: locked (fail-closed)");
    cardSet.mockClear();
    form?.dispatchEvent(new activeSandbox.window.Event("submit", { cancelable: true }));
    await flushMicrotasks();
    expect(cardSet).not.toHaveBeenCalled();

    handle.unmount();
  });

  it("mounts Agency Controls (O-1b browser allowlist, O-4 context pulse, O-3b coach/handsOff, A-6 webcam/pins, V-6b acoustic/subtitles)", async () => {
    activeSandbox = createHappyDomSandbox();
    const root = activeSandbox.window.document.createElement("div");
    activeSandbox.window.document.body.append(root);

    const mod = (await import(
      /* @vite-ignore */ join(ROOT, "src/renderer/src/settings/agencyControlsPanel.ts")
    )) as {
      normalizeBrowserAllowlistEntry: (raw: string) => { ok: boolean; value?: string; error?: string };
      mountAgencyControlsPanel: (
        rootEl: unknown,
        bridge: SettingsBridge,
        opts?: Record<string, unknown>,
      ) => {
        syncView: (v: SettingsView) => void;
        refresh: () => Promise<void>;
        unmount: () => void;
      };
    };

    expect(mod.normalizeBrowserAllowlistEntry("javascript:alert(1)").ok).toBe(false);
    expect(mod.normalizeBrowserAllowlistEntry("https://docs.example.com/guide")).toEqual({
      ok: true,
      value: "https://docs.example.com",
    });

    const { bridge, savedPatches } = makeMockBridge();
    const saveBrowser = vi.fn(async (patch: Record<string, unknown>) => ({
      interactiveBrowserActionsEnabled: Boolean(patch["interactiveBrowserActionsEnabled"]),
      allowlist: Array.isArray(patch["allowlist"]) ? (patch["allowlist"] as string[]) : [],
    }));
    const setPulse = vi.fn(async (enabled: boolean) => ({
      enabled,
      privacyRedacted: false,
      screenLocked: false,
      gamingActive: false,
      activeApp: "code",
      windowTitle: "editor",
      focusMinutes: 5,
      diagnostics: [],
      browser: null,
      sources: ["os-window"],
    }));
    const stopCoach = vi.fn(async () => ({ stopped: true }));
    const setAcoustic = vi.fn(async (enabled: boolean) => ({
      enabled,
      narrowedOnly: true,
      lastEvent: null,
    }));

    const handle = mod.mountAgencyControlsPanel(root, bridge, {
      autoLoad: false,
      browserAgency: {
        getConfig: async () => ({ interactiveBrowserActionsEnabled: false, allowlist: [] }),
        saveConfig: saveBrowser,
      },
      contextPulse: { getStatus: async () => null, setEnabled: setPulse },
      guidedCoach: { getStatus: async () => ({ active: true, session: null }), stop: stopCoach },
      acousticClassifier: { getStatus: async () => null, setEnabled: setAcoustic },
    });

    // Privacy & unverified-pin notices present immediately
    expect(root.textContent).toContain("NEVER mutates the KV-cached system prompt");
    expect(root.textContent).toContain("verifiedUpstreamPin=false");
    expect(root.textContent).toContain("RAM-only WebWorker");

    // Reject dangerous javascript: origin in allowlist
    const allowInput = root.querySelector("#cc-p3-browser-allowlist-input") as unknown as {
      value: string;
    };
    const allowForm = root.querySelector("form");
    expect(allowForm).not.toBeNull();
    allowInput.value = "javascript:alert(1)";
    allowForm?.dispatchEvent(new activeSandbox.window.Event("submit", { cancelable: true }));
    await flushMicrotasks();
    expect(saveBrowser).not.toHaveBeenCalled();
    expect(root.textContent).toContain("Refused unsafe URL scheme");

    // Add valid origin & toggle interactive browser actions
    allowInput.value = "https://docs.example.com/a/b";
    allowForm?.dispatchEvent(new activeSandbox.window.Event("submit", { cancelable: true }));
    await flushMicrotasks();
    expect(saveBrowser).toHaveBeenCalledWith(
      expect.objectContaining({ allowlist: ["https://docs.example.com"] }),
    );
    expect(root.textContent).toContain("https://docs.example.com");

    // Toggle SemanticContextPulse
    const pulseBox = root.querySelector("#cc-p3-context-pulse-enabled") as unknown as {
      checked: boolean;
      dispatchEvent: (e: unknown) => void;
    };
    pulseBox.checked = true;
    pulseBox.dispatchEvent(new activeSandbox.window.Event("change"));
    await flushMicrotasks();
    expect(setPulse).toHaveBeenCalledWith(true);

    // Toggle A-6 webcam head-tracking & V-6b Live Subtitles + AcousticEventClassifier
    const webcamBox = root.querySelector("#cc-p3-webcam-head-tracking") as unknown as {
      checked: boolean;
      dispatchEvent: (e: unknown) => void;
    };
    webcamBox.checked = true;
    webcamBox.dispatchEvent(new activeSandbox.window.Event("change"));
    await flushMicrotasks();
    expect(savedPatches).toContainEqual({ webcamPresence: true });

    const acousticBox = root.querySelector("#cc-p3-acoustic-classifier") as unknown as {
      checked: boolean;
      dispatchEvent: (e: unknown) => void;
    };
    acousticBox.checked = true;
    acousticBox.dispatchEvent(new activeSandbox.window.Event("change"));
    await flushMicrotasks();
    expect(setAcoustic).toHaveBeenCalledWith(true);

    const subsBox = root.querySelector("#cc-p3-live-subtitles-enabled") as unknown as {
      checked: boolean;
      dispatchEvent: (e: unknown) => void;
    };
    subsBox.checked = true;
    subsBox.dispatchEvent(new activeSandbox.window.Event("change"));
    await flushMicrotasks();
    expect(savedPatches).toContainEqual({ liveSubtitles: { enabled: true, mode: "ja-en" } });

    // Guided Coach stop button & Hands-Off stop banner
    const stopBtn = root.querySelector("#cc-p3-coach-stop");
    expect(stopBtn).not.toBeNull();
    stopBtn?.dispatchEvent(new activeSandbox.window.Event("click"));
    await flushMicrotasks();
    expect(stopCoach).toHaveBeenCalledTimes(1);

    handle.syncView(makeMinimalSettingsView({ handsOff: true }));
    expect(root.textContent).toContain("Hands-Off kill switch is ACTIVE");
    expect(root.textContent).toContain("Blocked (Hands-Off)");

    handle.unmount();
  });

  it("mounts Shared Scrapbook & Passive Episode Timeline with search/filter, XSS escaping, and 1-click Forget today", async () => {
    activeSandbox = createHappyDomSandbox();
    const root = activeSandbox.window.document.createElement("div");
    activeSandbox.window.document.body.append(root);

    const mod = (await import(
      /* @vite-ignore */ join(ROOT, "src/renderer/src/settings/scrapbookTimelinePanel.ts")
    )) as {
      mountScrapbookTimelinePanel: (
        rootEl: unknown,
        bridge: SettingsBridge,
        opts?: Record<string, unknown>,
      ) => {
        syncView: (v: SettingsView) => void;
        refresh: () => Promise<void>;
        unmount: () => void;
      };
    };

    const xssTitle = '<img src=x onerror="window.__pwn=1">Day 30 Milestone';
    const { bridge } = makeMockBridge({
      getDailyRituals: vi.fn(async (): Promise<DailyRitualsStatusView> => ({
        config: {
          morningHelloEnabled: false,
          eodWrapUpEnabled: false,
          milestoneCallbacksEnabled: false,
          gameLullBanterEnabled: false,
          morningWindow: { startHour: 6, endHour: 12 },
          eodWindow: { startHour: 17, endHour: 23 },
          gameBanterCooldownMs: 900_000,
          maxBanterPerSession: 3,
        },
        scrapbook: [
          {
            id: "sb-1",
            at: "2026-12-07T09:00:00.000Z",
            date: "2026-12-07",
            kind: "milestone" as const,
            title: xssTitle,
            summary: "Completed 30 days together.",
            dayNumber: 30,
            deletable: true as const,
            localOnly: true as const,
          },
          {
            id: "sb-2",
            at: "2026-12-06T20:00:00.000Z",
            date: "2026-12-06",
            kind: "deck_log" as const,
            title: "Shipped Phase 2",
            summary: "All hardware QA passed.",
            dayNumber: 29,
            deletable: true as const,
            localOnly: true as const,
          },
        ],
        daysTogether: 30,
        openLoopsCount: 2,
      })),
    });

    const listEpisodes = vi.fn(async () => [
      {
        id: 101,
        at: "2026-12-07T14:30:00.000Z",
        kind: "contextual_event",
        activeApp: "vscode",
        contextBucket: "connector:os_event_bus:work",
        summary: "Edited Phase 3 UI <script>evil()</script>",
      },
      {
        id: 100,
        at: "2026-12-05T10:00:00.000Z",
        kind: "contextual_event",
        activeApp: "terminal",
        contextBucket: "connector:os_event_bus:work",
        summary: "Ran offline test suite",
      },
    ]);

    const handle = mod.mountScrapbookTimelinePanel(root, bridge, {
      autoLoad: false,
      listPassiveEpisodes: listEpisodes,
    });

    // Zero fetch on boot when autoLoad: false, but for its one exception (R72): the Stories
    // section lists once on mount.
    expect(bridge.getDailyRituals).not.toHaveBeenCalled();
    expect(listEpisodes).not.toHaveBeenCalled();
    const calledAtBoot = Object.entries(bridge)
      .filter(([, call]) => vi.isMockFunction(call) && call.mock.calls.length > 0)
      .map(([name]) => name);
    expect(calledAtBoot).toEqual(["listStories"]);
    expect(bridge.listStories).toHaveBeenCalledTimes(1);

    // Load timeline
    await handle.refresh();
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(root.textContent).toContain("Day 30");
    expect(root.textContent).toContain("Next milestone: day 60");
    expect(root.textContent).toContain(xssTitle);
    expect(root.textContent).toContain("Shipped Phase 2");
    expect(root.textContent).toContain("Edited Phase 3 UI <script>evil()</script>");

    // Filter to deck_log only
    const filterSel = root.querySelector("#cc-p3-scrapbook-filter") as unknown as {
      value: string;
      dispatchEvent: (e: unknown) => void;
    };
    filterSel.value = "deck_log";
    filterSel.dispatchEvent(new activeSandbox.window.Event("change"));
    expect(root.textContent).toContain("Shipped Phase 2");
    expect(root.textContent).not.toContain("Completed 30 days together.");

    // Search filter across all entries
    filterSel.value = "all";
    filterSel.dispatchEvent(new activeSandbox.window.Event("change"));
    const searchInput = root.querySelector("#cc-p3-scrapbook-search") as unknown as {
      value: string;
      dispatchEvent: (e: unknown) => void;
    };
    searchInput.value = "vscode";
    searchInput.dispatchEvent(new activeSandbox.window.Event("input"));
    expect(root.textContent).toContain("Edited Phase 3 UI");
    expect(root.textContent).not.toContain("Shipped Phase 2");

    // 1-click "Forget today" removes today's passive episode and reports count
    searchInput.value = "";
    searchInput.dispatchEvent(new activeSandbox.window.Event("input"));
    const forgetTodayBtn = root.querySelector("#cc-p3-scrapbook-forget-today");
    expect(forgetTodayBtn).not.toBeNull();
    forgetTodayBtn?.dispatchEvent(new activeSandbox.window.Event("click"));
    await flushMicrotasks();
    expect(bridge.forgetEpisodicToday).toHaveBeenCalledWith(true);
    expect(root.textContent).toContain("Forgotten: 4 from today.");
    expect(root.textContent).not.toContain("Edited Phase 3 UI");
    expect(root.textContent).toContain("Ran offline test suite");

    handle.unmount();
  });

  describe("Turn X-Ray hearing timeline", () => {
    interface DomLike {
      textContent: string | null;
      hidden?: boolean;
      classList: { contains: (name: string) => boolean };
      querySelector: (selector: string) => DomLike | null;
      querySelectorAll: (selector: string) => ArrayLike<DomLike>;
    }
    const hearingTurn = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
      seq: 1,
      route: "voice",
      base: "speech-end",
      startedAt: Date.UTC(2026, 11, 13, 10, 0, 0),
      marks: { transcript: 300, firstCue: 420, answerScheduled: 900, answerStarted: 1010, firstResult: 1400 },
      interruptions: [{ atMs: 2000, silentAfterMs: 130 }],
      heardAfterMs: 1010,
      heardFrom: "answerStarted",
      ...over,
    });

    const mountWith = async (
      diagnostics: Record<string, unknown>,
      traces: ShownTrace[] = [],
    ): Promise<{ root: DomLike; text: () => string }> => {
      // A test may mount more than once: end the earlier sandbox so its globals are not leaked.
      activeSandbox?.cleanup();
      activeSandbox = createHappyDomSandbox();
      const root = activeSandbox.window.document.createElement("div");
      activeSandbox.window.document.body.append(root);
      const mod = (await import(
        /* @vite-ignore */ join(ROOT, "src/renderer/src/settings/turnXrayPanel.ts")
      )) as {
        mountTurnXrayPanel: (
          rootEl: unknown,
          bridge: SettingsBridge,
          opts?: Record<string, unknown>,
        ) => { refresh: () => Promise<void> };
      };
      const { bridge } = makeMockBridge({ traces: vi.fn(async () => traces) });
      const handle = mod.mountTurnXrayPanel(root, bridge, {
        getDiagnostics: async () => ({ ttfaMs: null, ...diagnostics }),
      });
      await handle.refresh();
      return { root, text: () => root.textContent ?? "" };
    };

    it("the panel shows heard-her-after with its source and a row per turn", async () => {
      const { root, text } = await mountWith({
        ttfaMs: 1010,
        heardFrom: "answerStarted",
        recentHearing: [
          hearingTurn(),
          hearingTurn({ seq: 2, route: "fast", heardAfterMs: 640, heardFrom: "firstCue", waitedOnHim: true }),
        ],
      });
      const metric = root.querySelector('[data-metric="ttfa"]');
      expect(metric?.textContent).toContain("Heard her after");
      expect(metric?.textContent).toContain("1010 ms");
      expect(metric?.textContent).toContain("From her first audio");
      expect(root.querySelector('[data-metric="ttfa"] .p3-metric-value')?.textContent).toBe("1010 ms");
      expect(text()).not.toContain("Time-to-First-Audio");
      const rows = root.querySelectorAll("[data-hearing-row]");
      expect(rows).toHaveLength(2);
      expect(rows[1]?.textContent).toContain("640 ms");
      expect(rows[1]?.textContent).toContain("cue");
      expect(rows[1]?.textContent).toContain("Fast command");
      expect(rows[0]?.textContent).toContain("Voice");
      const label = (rows[0]?.querySelector("summary") as unknown as { getAttribute: (n: string) => string | null }).getAttribute("aria-label");
      expect(label).toMatch(/^Heard after 1010 ms, from her first audio, at .+, voice$/);
      expect(root.querySelector(".p3-hearing-head")?.textContent).toContain("Route");
      expect(rows[0]?.textContent).toContain("2000 ms");
      expect(rows[0]?.textContent).toContain("130 ms");
      expect(rows[1]?.textContent).toContain("waited on you");
      expect(rows[0]?.textContent).not.toContain("waited on you");
    });

    describe("the budget line", () => {
      const lineOf = (root: DomLike): DomLike | null =>
        root.querySelector("[data-budget-stop]");

      it("shows only on a budget-stopped latest turn, with seconds in the code font", async () => {
        const { root } = await mountWith({
          recentHearing: [],
          budgetStop: { kind: "spoken", limitMs: 20_000, usedMs: 21_400, notStarted: ["web_search", "read_file"] },
        });
        const line = lineOf(root);
        expect(line).not.toBeNull();
        expect(line?.querySelector("summary")?.textContent).toBe(
          "Stopped at the time budget: 20 s for a spoken turn, 21.4 s used",
        );
        const nums = line?.querySelectorAll("summary .p3-budget-num") ?? [];
        expect(Array.from(nums).map((n) => n.textContent)).toEqual(["20 s", "21.4 s"]);
        expect(line?.classList.contains("p3-budget-stop")).toBe(true);
        expect(line?.textContent).toContain("Not started: web_search, read_file");
      });

      it("uses the kind words for typed, event and away turns", async () => {
        const words: Array<[string, string]> = [
          ["typed", "typed turn"],
          ["event", "turn she started"],
          ["away", "turn while you were away"],
        ];
        for (const [kind, phrase] of words) {
          const { root } = await mountWith({
            recentHearing: [],
            budgetStop: { kind, limitMs: 30_000, usedMs: 30_040, notStarted: [] },
          });
          expect(lineOf(root)?.querySelector("summary")?.textContent).toBe(
            `Stopped at the time budget: 30 s for a ${phrase}, 30.0 s used`,
          );
          expect(lineOf(root)?.textContent).not.toContain("Not started");
        }
      });

      it("always opens to something, even with nothing declined", async () => {
        const { root } = await mountWith({
          recentHearing: [],
          budgetStop: { kind: "spoken", limitMs: 20_000, usedMs: 20_100, notStarted: [] },
        });
        expect(lineOf(root)?.querySelector(".p3-budget-detail")?.textContent).toBe(
          "Wrapped up before her next step.",
        );
      });

      it("says turn for a kind it does not know", async () => {
        const { root } = await mountWith({
          recentHearing: [],
          budgetStop: { kind: "mystery", limitMs: 20_000, usedMs: 21_400, notStarted: [] },
        });
        const text = lineOf(root)?.querySelector("summary")?.textContent;
        expect(text).toBe("Stopped at the time budget: 20 s for a turn, 21.4 s used");
        expect(lineOf(root)?.textContent).not.toContain("undefined");
      });

      it("is absent when budgetStop is null or missing", async () => {
        for (const diag of [{ recentHearing: [], budgetStop: null }, { recentHearing: [] }]) {
          const line = lineOf((await mountWith(diag)).root);
          expect(line?.hidden).toBe(true);
          expect(line?.textContent).toBe("");
        }
      });
    });

    it("names scheduled audio as the source and shows the empty state", async () => {
      const sched = await mountWith({ ttfaMs: 900, heardFrom: "answerScheduled", recentHearing: [] });
      expect(sched.text()).toContain("From scheduled audio · within target");
      expect(sched.text()).toContain("No spoken turns yet since the app started");
    });

    it("names a cue as the source when nothing else played", async () => {
      const cue = await mountWith({ ttfaMs: 420, heardFrom: "firstCue", recentHearing: [] });
      expect(cue.text()).toContain("From the cue");
    });

    it("a typed latest turn is shown as text, not audio", async () => {
      const { root } = await mountWith({ ttfaMs: null, latestTyped: true, firstTextMs: 350, recentHearing: [] });
      const metric = root.querySelector('[data-metric="ttfa"]');
      expect(metric?.textContent).toContain("350 ms");
      expect(metric?.textContent).toContain("First words on screen (typed turn, no audio)");
      expect(metric?.textContent).not.toContain("first audio");
    });

    it("a typed latest turn without a first word never shows a spoken number", async () => {
      const { root } = await mountWith({
        ttfaMs: 777,
        heardFrom: "answerStarted",
        latestTyped: true,
        firstTextMs: null,
        recentHearing: [],
      });
      const text = root.querySelector('[data-metric="ttfa"]')?.textContent ?? "";
      expect(text).toContain("Latest turn was typed");
      expect(root.querySelector('[data-metric="ttfa"] .p3-metric-value')?.textContent).toBe("—");
      expect(text).not.toContain("777");
    });

    it("a latest record with no number says it was not heard, not that telemetry is awaited", async () => {
      const heard = await mountWith({
        ttfaMs: null,
        recentHearing: [hearingTurn({ heardAfterMs: undefined, heardFrom: undefined })],
      });
      const text = heard.root.querySelector('[data-metric="ttfa"]')?.textContent ?? "";
      expect(text).toContain("Not heard — no answer audio for the latest turn");
      expect(text).not.toContain("Awaiting");
    });

    it("with no record at all it still says telemetry is awaited", async () => {
      const none = await mountWith({ ttfaMs: null, recentHearing: [] });
      expect(none.root.querySelector('[data-metric="ttfa"]')?.textContent).toContain(
        "Awaiting spoken turn telemetry",
      );
    });

    it("slow turns take the beacon colour and the hint shows only when attached", async () => {
      const css = readFileSync(join(ROOT, "src/renderer/src/settings/phase3Panels.css"), "utf8");
      // Same specificity as .p3-hearing-num, so the slow rule must be compound or come later.
      expect(css).toContain(".p3-hearing-num.p3-hearing-slow {");
      expect(css).toMatch(/\.p3-hearing-num\.p3-hearing-slow \{[^}]*var\(--beacon\)/);
      const { root } = await mountWith({
        ttfaMs: 1500,
        heardFrom: "answerStarted",
        recentHearing: [
          hearingTurn({ heardAfterMs: 1500 }),
          hearingTurn({ seq: 2, heardAfterMs: undefined, heardFrom: undefined }),
        ],
      });
      const rows = root.querySelectorAll("[data-hearing-row]") as unknown as ArrayLike<{
        querySelector: (s: string) => { getAttribute: (n: string) => string | null; title?: string } | null;
      }>;
      expect(rows[0]?.querySelector(".p3-hearing-slow")).not.toBeNull();
      expect(root.querySelectorAll("dt[title]")).toHaveLength(0);
      expect(rows[1]?.querySelector("summary")?.getAttribute("aria-label")).toMatch(
        /^Not heard, at .+, voice$/,
      );
    });

    it("attached mode says why the first result is missing", async () => {
      const { root } = await mountWith({
        ttfaMs: 640,
        heardFrom: "firstCue",
        firstResultUnmeasured: true,
        recentHearing: [hearingTurn({ marks: { transcript: 200, firstCue: 640 }, interruptions: [] })],
      });
      const row = root.querySelector("[data-hearing-row]");
      expect(row?.querySelector('[data-hearing-field="firstResult"]')?.textContent).toBe(
        "Not measured when attached",
      );
    });

    it("a missing first result shows a dash", async () => {
      const { root } = await mountWith({
        ttfaMs: 640,
        heardFrom: "firstCue",
        recentHearing: [
          hearingTurn({
            marks: { transcript: 200, firstCue: 640 },
            interruptions: [],
            heardAfterMs: 640,
            heardFrom: "firstCue",
          }),
        ],
      });
      const row = root.querySelector("[data-hearing-row]");
      const result = row?.querySelector('[data-hearing-field="firstResult"]');
      expect(result?.textContent).toContain("—");
      expect(row?.querySelector('[data-hearing-field="answerStarted"]')?.textContent).toContain("—");
      expect(row?.querySelector('[data-hearing-field="transcript"]')?.textContent).toContain("200 ms");
    });

    it("no text from the turn appears in the panel", async () => {
      const secret = "SECRET-SAID-PHRASE";
      const reply = "SECRET-REPLY-PREVIEW";
      const trace = {
        at: "2026-12-13T10:00:00.000Z",
        kind: "user",
        said: secret,
        reply,
        brain: "standard-9b",
        summary: "no tools used",
        offered: 1,
        offeredTools: [],
        picked: [],
        calls: [],
        checks: [],
        withheld: false,
        spoken: true,
        ms: { whole: 780, firstWord: 410, tts: 140 },
        tokens: { read: 1, written: 1, held: 2 },
      } as unknown as ShownTrace;
      const { root, text } = await mountWith(
        { ttfaMs: 1010, heardFrom: "answerStarted", recentHearing: [hearingTurn()] },
        [trace],
      );
      expect(text()).not.toContain(secret);
      expect(text()).not.toContain(reply);
      expect(root.querySelector('[data-metric="ttfa"]')?.textContent).not.toContain("410");
    });
  });

  it("mounts Turn X-Ray diagnostics strip and fail-closed Run Doctor Fix enhancement in #doctor-status-root", async () => {
    activeSandbox = createHappyDomSandbox();
    const xrayRoot = activeSandbox.window.document.createElement("div");
    const doctorRoot = activeSandbox.window.document.createElement("div");
    // Simulate existing Phase 1 doctor card mounted first
    const p1Card = activeSandbox.window.document.createElement("div");
    p1Card.className = "cc-phase1-card";
    const p1Row = activeSandbox.window.document.createElement("div");
    p1Row.className = "cc-phase1-actions";
    const p1Btn = activeSandbox.window.document.createElement("button");
    p1Btn.id = "doctor-status-run";
    p1Btn.textContent = "Run Doctor Check (Read-Only)";
    const p1Status = activeSandbox.window.document.createElement("p");
    p1Status.className = "cc-phase1-status";
    const p1List = activeSandbox.window.document.createElement("ul");
    p1List.className = "cc-phase1-list";
    p1Row.append(p1Btn);
    p1Card.append(p1Row, p1Status, p1List);
    doctorRoot.append(p1Card);
    activeSandbox.window.document.body.append(xrayRoot, doctorRoot);

    const mod = (await import(
      /* @vite-ignore */ join(ROOT, "src/renderer/src/settings/turnXrayPanel.ts")
    )) as {
      mountTurnXrayPanel: (
        rootEl: unknown,
        bridge: SettingsBridge,
        opts?: Record<string, unknown>,
      ) => {
        syncView: (v: SettingsView) => void;
        refresh: () => Promise<void>;
        unmount: () => void;
      };
      enhanceDoctorStatusPanel: (
        rootEl: unknown,
        bridge: SettingsBridge,
        opts?: Record<string, unknown>,
      ) => {
        setLocked: (locked: boolean) => void;
        unmount: () => void;
      };
    };

    const { bridge } = makeMockBridge({
      traces: vi.fn(async (): Promise<ShownTrace[]> => [
        {
          at: "2026-12-07T19:00:00.000Z",
          kind: "user",
          said: "Check VRAM",
          reply: "All clear",
          brain: "standard-9b",
          summary: "no tools used",
          offered: 6,
          offeredTools: [],
          picked: [],
          calls: [],
          checks: [],
          withheld: false,
          ms: { whole: 780, firstWord: 410, tts: 140 },
          tokens: { read: 120, written: 24, held: 144 },
        },
      ]),
    });

    const xray = mod.mountTurnXrayPanel(xrayRoot, bridge, {
      autoLoad: false,
      getDiagnostics: async () => ({
        ttfaMs: 550,
        vramUsedMb: 6144,
        vramTotalMb: 16384,
        cpuRamUsedMb: 4096,
        cpuRamCapMb: 16384,
        onnxPoolLoaded: 2,
        onnxPoolCapacity: 4,
        activeTier: "standard (16gb)",
        cascadeRoute: "local (direct)",
        aecErleDb: 17.4,
        attentionState: "deep_focus",
        queuedDigestCount: 2,
      }),
    });

    await xray.refresh();
    expect(xrayRoot.textContent).toContain("550 ms");
    expect(xrayRoot.textContent).toContain("6.0 GiB / 16.0 GiB");
    expect(xrayRoot.textContent).toContain("ONNX pool: 2/4 loaded");
    expect(xrayRoot.textContent).toContain("standard (16gb)");
    expect(xrayRoot.textContent).toContain("17.4 dB");
    expect(xrayRoot.textContent).toContain("deep_focus");
    expect(xrayRoot.textContent).toContain("standard-9b");

    // Enhance #doctor-status-root while keeping #doctor-status-run intact
    const runDoctorFix = vi.fn(async (): Promise<DoctorReport> => ({
      version: 1,
      checkedAt: "2026-12-07T19:05:00.000Z",
      dataDir: "/tmp/astra",
      modelsDir: "/tmp/astra/models",
      fixMode: true,
      ok: true,
      summary: { ok: 8, warn: 1, error: 0, fixed: 1, manualActionRequired: 1 },
      findings: [
        {
          id: "orphan-model-parts",
          title: "Orphan model .part downloads",
          severity: "ok",
          summary: "Removed 1 stale .part download",
          fixable: true,
          fixed: true,
        },
        {
          id: "mcp-lockfile-integrity",
          title: "MCP lockfile <script>alert(1)</script>",
          severity: "warn",
          summary: "Pin drift detected",
          fixable: false,
          fixed: false,
          manualAction: "Review MCP pins manually",
        },
      ],
    }));

    const doctorFix = mod.enhanceDoctorStatusPanel(doctorRoot, bridge, { runDoctorFix });
    expect(doctorRoot.querySelector("#doctor-status-run")).not.toBeNull();
    const fixBtn = doctorRoot.querySelector("#cc-p3-doctor-fix-btn") as unknown as {
      disabled: boolean;
      dispatchEvent: (e: unknown) => void;
    };
    expect(fixBtn).not.toBeNull();

    // Locked vault refuses Doctor Fix fail-closed
    doctorFix.setLocked(true);
    expect(fixBtn.disabled).toBe(true);
    fixBtn.dispatchEvent(new activeSandbox.window.Event("click"));
    await flushMicrotasks();
    expect(runDoctorFix).not.toHaveBeenCalled();

    // Unlocked vault executes fail-closed Doctor Fix and escapes findings via textContent
    doctorFix.setLocked(false);
    fixBtn.dispatchEvent(new activeSandbox.window.Event("click"));
    await flushMicrotasks();
    expect(runDoctorFix).toHaveBeenCalledTimes(1);
    expect(doctorRoot.querySelector("script")).toBeNull();
    expect(doctorRoot.textContent).toContain("1 fixed, 1 manual action(s)");
    expect(doctorRoot.textContent).toContain("[FIXED]");
    expect(doctorRoot.textContent).toContain("[MANUAL ACTION]");

    xray.unmount();
    doctorFix.unmount();
  });

  it("boots cleanly inside the real Settings page with zero unanswered IPC calls, zero missing IDs, and tab isolation", async () => {
    activeSettingsPage = await openSettingsPage();
    expect(activeSettingsPage.missingIds).toEqual([]);
    expect(activeSettingsPage.strayErrors).toEqual([]);
    expect(activeSettingsPage.electron.unanswered).toEqual([]);

    // All 4 Phase 3 panels + Doctor Fix button are present on the real Settings page
    expect(activeSettingsPage.byId("cloud-cascade-root").querySelector('[data-panel="cloud-cascade"]')).not.toBeNull();
    expect(activeSettingsPage.byId("agency-controls-root").querySelector('[data-panel="agency-controls"]')).not.toBeNull();
    expect(activeSettingsPage.byId("scrapbook-timeline-root").querySelector('[data-panel="scrapbook-timeline"]')).not.toBeNull();
    expect(activeSettingsPage.byId("turn-xray-root").querySelector('[data-panel="turn-xray"]')).not.toBeNull();
    expect(activeSettingsPage.byId("cc-p3-doctor-fix-btn")).not.toBeNull();

    // Each panel is on its own page: the everyday ones, and those under Advanced
    activeSettingsPage.setChecked("advancedSettings", true);
    activeSettingsPage.click("cc-tab-engine");
    expect(activeSettingsPage.isShown("cloud-cascade-root")).toBe(true);
    expect(activeSettingsPage.isShown("agency-controls-root")).toBe(false);

    activeSettingsPage.click("cc-tab-rules");
    expect(activeSettingsPage.isShown("agency-controls-root")).toBe(true);
    expect(activeSettingsPage.isShown("scrapbook-timeline-root")).toBe(false);

    activeSettingsPage.click("cc-tab-memory");
    activeSettingsPage.query("#scrapbook").setAttribute("open", "");
    expect(activeSettingsPage.isShown("scrapbook-timeline-root")).toBe(true);
    expect(activeSettingsPage.isShown("cloud-cascade-root")).toBe(false);
  }, testLimit(20_000));
});
