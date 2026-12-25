import { createSocket } from "node:dgram";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttentionArbiter } from "../src/core/attention.ts";
import { CloudProfileCardStore, CLOUD_PROFILE_CARD_DISCLOSED_KIND } from "../src/core/cloudProfileCard.ts";
import { ConfigStore } from "../src/core/config.ts";
import { SemanticContextPulse } from "../src/core/contextPulse.ts";
import { CostAuditLog } from "../src/core/costAudit.ts";
import { EpisodicGraph } from "../src/core/episodic.ts";
import { GuidedCoach } from "../src/core/guidedCoach.ts";
import { DEFAULT_PARALLEL_SLOTS } from "../src/core/llamaServerBackend.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import { ResourceGovernor } from "../src/core/resourceGovernor.ts";
import { HerStore } from "../src/core/store.ts";
import { FORBIDDEN_BUNDLE_FIELDS } from "../src/core/supportBundle.ts";
import { decodeOscPacket, registerVmcBridgeIpc, VmcBridge } from "../src/core/vmcBridge.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { PHASE3_SETTINGS_IPC_CHANNELS } from "../src/shared/phase3SettingsIpc.ts";
import { TAILSCALE_MESH_IPC } from "../src/shared/tailscaleMesh.ts";
import { VMC_BRIDGE_CHANNELS } from "../src/shared/vmcBridgeIpc.ts";

const ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

async function makeTempDir(prefix = "astra-p3-wiring-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
  vi.doUnmock("electron");
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("Phase 3 Cross-Track Integration Wiring (Tracks 1, 2, 3, 4, 5)", () => {
  it("keeps preload sources pure (import type only) with 1:1 inline channel parity across Tracks 1, 4, and 5", async () => {
    const settingsPreload = await readFile(join(ROOT, "src", "preload", "settings.ts"), "utf8");
    const indexPreload = await readFile(join(ROOT, "src", "preload", "index.ts"), "utf8");

    for (const [name, src] of [
      ["src/preload/settings.ts", settingsPreload],
      ["src/preload/index.ts", indexPreload],
    ] as const) {
      const runtimeImports = [...src.matchAll(/^\s*import\s+(?!type\b)[^;]+from\s+["']([^"']+)["']/gm)]
        .map((m) => m[1] ?? "")
        .filter((spec) => spec !== "electron");
      expect(runtimeImports, `${name} must have zero non-electron runtime imports`).toEqual([]);
    }

    for (const channel of Object.values(PHASE3_SETTINGS_IPC_CHANNELS)) {
      expect(settingsPreload, `settings preload missing inline channel "${channel}"`).toContain(
        `"${channel}"`,
      );
    }
    for (const channel of Object.values(VMC_BRIDGE_CHANNELS)) {
      expect(settingsPreload, `settings preload missing inline VMC channel "${channel}"`).toContain(
        `"${channel}"`,
      );
    }
    for (const channel of Object.values(TAILSCALE_MESH_IPC)) {
      expect(settingsPreload, `settings preload missing inline mesh channel "${channel}"`).toContain(
        `"${channel}"`,
      );
    }
    expect(indexPreload).toContain('"stage:set-hologram-shader"');
    expect(indexPreload).toContain('"stage:set-live-subtitles"');
  });

  it("wires Track 1 Control Center modular IPC handlers with fail-closed window, lock, and handsOff guards", async () => {
    const dir = await makeTempDir("astra-p3-cc-ipc-");
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

    vi.doMock("electron", () => ({
      ipcMain: {
        handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
          handlers.set(channel, listener);
        },
        on: vi.fn(),
        removeHandler: (channel: string) => {
          handlers.delete(channel);
        },
      },
      dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
    }));

    const { registerCloudCascadeIpc } = await import("../src/main/settingsHandlers/cloudCascadeIpc.ts");
    const { registerCompanionSoulIpc } = await import(
      "../src/main/settingsHandlers/companionSoulIpc.ts"
    );
    const { registerMissionRecoveryIpc } = await import(
      "../src/main/settingsHandlers/missionRecoveryIpc.ts"
    );

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    const store = new HerStore(join(dir, "her.db"));
    cleanups.push(() => store.close());

    const episodicGraph = new EpisodicGraph(store);
    episodicGraph.recordEpisode({
      kind: "contextual_event",
      activeApp: "code",
      mode: "deep_focus",
      contextBucket: "connector:os_event_bus:code",
      summary: "Edited Phase 3 integration tests",
      localOnly: true,
      passiveOsEvent: true,
    });

    const cloudProfileCard = new CloudProfileCardStore(join(dir, "cloud-profile-card.json"));
    await cloudProfileCard.load();

    const costAudit = new CostAuditLog({ file: join(dir, "cost-audit.jsonl") });
    await costAudit.record({
      taskId: "t-cloud-1",
      kind: "model_call",
      provider: "openai",
      modelId: "gpt-4o-mini",
      locality: "remote-internet",
      disclosedDataKinds: ["prompt", CLOUD_PROFILE_CARD_DISCLOSED_KIND],
      explicitCostUsd: 0.0025,
    });
    await costAudit.record({
      taskId: "t-cloud-2",
      kind: "model_call_blocked",
      provider: "openai",
      modelId: "gpt-4o-mini",
      locality: "remote-internet",
    });

    const resourceGovernor = new ResourceGovernor({
      hardwareProfile: {
        totalVramBytes: 16 * 1024 ** 3,
        freeVramBytes: 12 * 1024 ** 3,
        systemRamBytes: 32 * 1024 ** 3,
        cpuThreads: 16,
        activeGameOrRender: false,
        gpuVendor: "nvidia",
        gpuName: "Test 16GB GPU",
      },
    });
    cleanups.push(() => resourceGovernor.dispose());

    const modelRouter = new ModelRouter({ resourceGovernor });
    const attentionArbiter = new AttentionArbiter();
    attentionArbiter.observeSignals({
      gameActive: false,
      voiceActive: false,
      screenLocked: false,
      idleSeconds: 5,
      phoneOnLan: false,
      activeApp: "code",
      focusMinutes: 15,
    });
    cleanups.push(() => attentionArbiter.dispose());

    const contextPulse = new SemanticContextPulse({ enabled: false });
    cleanups.push(() => contextPulse.dispose());

    const guidedCoach = new GuidedCoach({
      isHandsOff: () => config.value.handsOff,
    });
    cleanups.push(() => guidedCoach.dispose());

    let locked = false;
    const TRUSTED_EVENT = { sender: "settings-win" };
    const UNTRUSTED_EVENT = { sender: "other-win" };
    const assertSettingsWindow = (event: unknown): void => {
      if (event !== TRUSTED_EVENT) throw new Error("Not allowed from here.");
    };
    const assertDataUnlocked = (label: string): void => {
      if (locked) throw new Error(`Vault locked before ${label}.`);
    };

    registerCloudCascadeIpc({
      config,
      assertSettingsWindow: assertSettingsWindow as never,
      assertDataUnlocked,
      isDataLocked: () => locked,
      settingsView: () => ({}) as never,
      engine: () => null,
      chooseBrain: vi.fn(),
      resourceGovernor: () => resourceGovernor,
      cloudProfileCard: () => cloudProfileCard,
      costAudit: () => costAudit,
      isSessionReadLocalOnly: () => true,
      modelRouter: () => modelRouter,
      managedLlamaServer: () => null,
      sendDownloadProgress: vi.fn(),
      sendCustomBrainDownloadProgress: vi.fn(),
      rebuildTrayMenu: vi.fn(),
    });

    registerCompanionSoulIpc({
      config,
      assertSettingsWindow: assertSettingsWindow as never,
      assertDataUnlocked,
      getSettingsWindow: () => null,
      settingsView: () => ({}) as never,
      memoryStore: () => null,
      episodicGraph: () => episodicGraph,
      isDataLocked: () => locked,
      resourceGovernor: () => resourceGovernor,
      attentionArbiter: () => attentionArbiter,
      modelRouter: () => modelRouter,
      latestTtfaMs: () => 420,
      latestAecErleDb: () => 14.5,
      dataDir: () => dir,
      workspaceDir: () => dir,
    });

    registerMissionRecoveryIpc({
      config,
      assertSettingsWindow: assertSettingsWindow as never,
      assertDataUnlocked,
      getSettingsWindow: () => null,
      settingsView: () => ({}) as never,
      sendWindowsAgentStatus: vi.fn(),
      contextPulse: () => contextPulse,
      guidedCoach: () => guidedCoach,
      isFullscreenGameActive: () => false,
    });

    const invoke = async <T = unknown>(channel: string, event: unknown, arg?: unknown): Promise<T> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing registered IPC handler "${channel}"`);
      return (await fn(event, arg)) as T;
    };

    // 1. Every Phase 3 channel rejects untrusted windows fail-closed.
    for (const ch of Object.values(PHASE3_SETTINGS_IPC_CHANNELS)) {
      await expect(invoke(ch, UNTRUSTED_EVENT, {})).rejects.toThrow(/Not allowed from here/i);
    }

    // 2. Every mutating Phase 3 channel fails closed when data vault is locked.
    locked = true;
    const mutatingCalls: Array<[string, unknown]> = [
      ["settings:cloud-profile-card-set", { enabled: true, displayName: "Captain" }],
      ["settings:cloud-profile-card-clear", undefined],
      ["settings:doctor-fix", undefined],
      ["settings:cascade-configure", { enabled: true, mode: "small-to-large" }],
      ["settings:managed-llama-configure", { enabled: true }],
      ["settings:browser-agency-save", { interactiveBrowserActionsEnabled: true }],
      ["settings:context-pulse-set-enabled", { enabled: true }],
      ["settings:guided-coach-stop", undefined],
      ["settings:acoustic-classifier-set-enabled", { enabled: true }],
    ];
    for (const [ch, payload] of mutatingCalls) {
      await expect(invoke(ch, TRUSTED_EVENT, payload), `${ch} must reject while locked`).rejects.toThrow(
        /Vault locked/i,
      );
    }
    expect(await invoke("settings:episodic-list", TRUSTED_EVENT, { limit: 10 })).toEqual([]);
    locked = false;

    // 3. Hands-Off kill switch blocks enabling active Phase 2 engines fail-closed (disabling stays allowed).
    await config.update({ handsOff: true });
    await expect(
      invoke("settings:cascade-configure", TRUSTED_EVENT, { enabled: true }),
    ).rejects.toThrow(/Hands-Off/i);
    await expect(
      invoke("settings:managed-llama-configure", TRUSTED_EVENT, { enabled: true }),
    ).rejects.toThrow(/Hands-Off/i);
    await expect(
      invoke("settings:browser-agency-save", TRUSTED_EVENT, {
        interactiveBrowserActionsEnabled: true,
      }),
    ).rejects.toThrow(/Hands-Off/i);
    await expect(
      invoke("settings:context-pulse-set-enabled", TRUSTED_EVENT, { enabled: true }),
    ).rejects.toThrow(/Hands-Off/i);
    await expect(
      invoke("settings:acoustic-classifier-set-enabled", TRUSTED_EVENT, { enabled: true }),
    ).rejects.toThrow(/Hands-Off/i);

    const coachWhileHandsOff = await invoke<{ active: boolean; blockedReason: string | null }>(
      "settings:guided-coach-status",
      TRUSTED_EVENT,
    );
    expect(coachWhileHandsOff.blockedReason).toBe("hands-off");

    // 4. Unlocked + Hands-Off cleared: full happy-path round-trip verification.
    await config.update({ handsOff: false });

    const savedCard = await invoke<{ state: { enabled: boolean; fields: { displayName: string } } }>(
      "settings:cloud-profile-card-set",
      TRUSTED_EVENT,
      { enabled: true, displayName: "Captain", tonePreferences: "Direct and calm" },
    );
    expect(savedCard.state.enabled).toBe(true);
    expect(savedCard.state.fields.displayName).toBe("Captain");

    const auditSummary = await invoke<{
      offMachineCalls: number;
      blockedCalls: number;
      cloudProfileCardDisclosures: number;
      sessionReadLocalOnly: boolean;
    }>("settings:cost-audit-summary", TRUSTED_EVENT);
    expect(auditSummary.offMachineCalls).toBe(1);
    expect(auditSummary.blockedCalls).toBe(1);
    expect(auditSummary.cloudProfileCardDisclosures).toBe(1);
    expect(auditSummary.sessionReadLocalOnly).toBe(true);

    const cascadeAfter = await invoke<{
      enabled: boolean;
      mode: string;
      vramGuardActive: boolean;
      confidenceThreshold: number;
    }>("settings:cascade-configure", TRUSTED_EVENT, {
      enabled: true,
      mode: "game-mode-lan-failover",
      confidenceThreshold: 0.8,
    });
    expect(cascadeAfter.enabled).toBe(true);
    expect(cascadeAfter.mode).toBe("game-mode-lan-failover");
    expect(cascadeAfter.vramGuardActive).toBe(true);
    expect(cascadeAfter.confidenceThreshold).toBe(0.8);

    const llamaAfter = await invoke<{ enabled: boolean; host: string }>(
      "settings:managed-llama-configure",
      TRUSTED_EVENT,
      { enabled: true, enableMtp: true },
    );
    expect(llamaAfter.enabled).toBe(true);
    expect(llamaAfter.host).toBe("127.0.0.1");
    // Saving the switch keeps the slots an unsaved setup runs, and everything it does not show.
    expect(config.value.inference.managedLlamaServer?.parallelSlots).toBe(DEFAULT_PARALLEL_SLOTS);
    await config.update({
      inference: {
        ...config.value.inference,
        managedLlamaServer: {
          enabled: true,
          modelPath: "",
          modelId: "",
          mmprojPath: "",
          binaryPath: "",
          port: 0,
          enableMtp: true,
          cpuMoeLayers: null,
          parallelSlots: 4,
          speculativeMode: "draft-dflash",
          draftModelPath: "/models/draft.gguf",
        },
      },
    });
    await invoke("settings:managed-llama-configure", TRUSTED_EVENT, { enabled: false });
    expect(config.value.inference.managedLlamaServer).toMatchObject({
      enabled: false,
      enableMtp: true,
      parallelSlots: 4,
      speculativeMode: "draft-dflash",
      draftModelPath: "/models/draft.gguf",
    });

    await expect(
      invoke("settings:browser-agency-save", TRUSTED_EVENT, {
        allowlist: ["javascript:alert(1)"],
      }),
    ).rejects.toThrow(/unsafe URL scheme/i);
    const browserSaved = await invoke<{
      interactiveBrowserActionsEnabled: boolean;
      allowlist: string[];
    }>("settings:browser-agency-save", TRUSTED_EVENT, {
      interactiveBrowserActionsEnabled: true,
      allowlist: ["https://Docs.Example.com/guide", "github.com"],
    });
    expect(browserSaved.interactiveBrowserActionsEnabled).toBe(true);
    expect(browserSaved.allowlist).toEqual(["https://docs.example.com", "github.com"]);

    const pulseEnabled = await invoke<{ enabled: boolean }>(
      "settings:context-pulse-set-enabled",
      TRUSTED_EVENT,
      { enabled: true },
    );
    expect(pulseEnabled.enabled).toBe(true);
    expect(contextPulse.isEnabled()).toBe(true);

    const coachSession = await guidedCoach.start("Open Display Settings", {
      steps: [{ label: "Settings", instruction: "Open Settings" }],
    });
    expect(coachSession.active).toBe(true);
    const coachBeforeStop = await invoke<{ active: boolean }>(
      "settings:guided-coach-status",
      TRUSTED_EVENT,
    );
    expect(coachBeforeStop.active).toBe(true);
    expect(await invoke("settings:guided-coach-stop", TRUSTED_EVENT)).toEqual({ stopped: true });
    expect(guidedCoach.getSession()?.active ?? false).toBe(false);

    const acousticOn = await invoke<{ enabled: boolean; narrowedOnly: boolean }>(
      "settings:acoustic-classifier-set-enabled",
      TRUSTED_EVENT,
      { enabled: true },
    );
    expect(acousticOn.enabled).toBe(true);
    expect(acousticOn.narrowedOnly).toBe(true);

    const episodes = await invoke<Array<{ activeApp: string; summary: string }>>(
      "settings:episodic-list",
      TRUSTED_EVENT,
      { limit: 10 },
    );
    expect(episodes).toHaveLength(1);
    expect(episodes[0]?.activeApp).toBe("code");

    const doctorFix = await invoke<{ fixMode: boolean }>("settings:doctor-fix", TRUSTED_EVENT);
    expect(doctorFix.fixMode).toBe(true);

    const xray = await invoke<{
      ttfaMs: number | null;
      vramTotalMb: number | null;
      aecErleDb: number | null;
      attentionState: string | null;
    }>("settings:turn-xray-diagnostics", TRUSTED_EVENT);
    expect(xray.ttfaMs).toBe(420);
    expect(xray.vramTotalMb).toBe(16 * 1024);
    expect(xray.aecErleDb).toBe(14.5);
    expect(xray.attentionState).toBe("deep_focus");
  });

  it("the snapshot carries the latest spoken turn and the last 10 records", async () => {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    vi.doMock("electron", () => ({
      ipcMain: {
        handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
          handlers.set(channel, listener);
        },
        on: vi.fn(),
        removeHandler: (channel: string) => {
          handlers.delete(channel);
        },
      },
      dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
    }));
    const dir = await makeTempDir("astra-p3-hearing-snap-");
    const { registerCompanionSoulIpc } = await import(
      "../src/main/settingsHandlers/companionSoulIpc.ts"
    );
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    // oldest first, as HearingTimeline.recent returns them
    const turns = Array.from({ length: 12 }, (_, i) => ({
      seq: i + 1,
      route: "voice" as const,
      base: "speech-end" as const,
      startedAt: 1000 + i,
      marks: { answerStarted: 500 + i },
      interruptions: [],
      heardAfterMs: 500 + i,
      heardFrom: "answerStarted" as const,
    }));
    const asked: number[] = [];
    const spokenTrace = (spoken: boolean, firstWord: number) =>
      ({ spoken, ms: { whole: 900, firstWord, tts: 100 } }) as never;
    let traces: unknown[] = [];
    let notedTypedAt: number | undefined;
    const deps = {
      config,
      assertSettingsWindow: (() => undefined) as never,
      assertDataUnlocked: (() => undefined) as never,
      getSettingsWindow: () => null,
      settingsView: () => ({}) as never,
      memoryStore: () => null,
      isDataLocked: () => false,
      latestTtfaMs: () => 500 + 11,
      traces: () => traces as never,
      hearing: () => ({
        latest: () => turns[11],
        recent: (n: number) => {
          asked.push(n);
          return turns.slice(-n);
        },
        latestTypedAt: () => notedTypedAt,
      }),
      dataDir: () => dir,
      workspaceDir: () => dir,
    };
    registerCompanionSoulIpc(deps as never);
    const call = async (): Promise<Record<string, unknown>> =>
      (await handlers.get("settings:turn-xray-diagnostics")?.({ sender: "settings-win" })) as Record<
        string,
        unknown
      >;

    traces = [spokenTrace(true, 410)];
    const spoken = await call();
    expect(spoken["ttfaMs"]).toBe(511);
    expect(spoken["heardFrom"]).toBe("answerStarted");
    const recent = spoken["recentHearing"] as Array<{ seq: number }>;
    expect(recent).toHaveLength(10);
    expect(recent[0]?.seq).toBe(12); // newest first
    expect(recent[9]?.seq).toBe(3);
    expect(spoken["firstTextMs"] ?? null).toBeNull();

    // The records start at 1000 + i ms, so the latest spoken one started at 1011.
    const trace = (
      kind: string,
      spoken: boolean,
      at: number,
      firstWord: number | null,
    ): unknown => ({
      kind,
      spoken,
      at: new Date(at).toISOString(),
      ms: { whole: 900, firstWord, tts: 100 },
    });

    // forShow lists newest first: a newer typed user trace
    traces = [trace("user", false, 5000, 350)];
    const typed = await call();
    expect(typed["ttfaMs"]).toBeNull();
    expect(typed["latestTyped"]).toBe(true);
    expect(typed["firstTextMs"]).toBe(350);
    expect(typed["heardFrom"]).toBeUndefined();
    expect((typed["recentHearing"] as unknown[]).length).toBe(10);

    // typed with no first word: still no spoken number
    traces = [trace("user", false, 5000, null)];
    const noWord = await call();
    expect(noWord["ttfaMs"]).toBeNull();
    expect(noWord["latestTyped"]).toBe(true);
    expect(noWord["firstTextMs"]).toBeNull();

    // a typed trace older than the newest spoken record loses
    traces = [trace("user", false, 500, 350)];
    const older = await call();
    expect(older["ttfaMs"]).toBe(511);
    expect(older["latestTyped"]).toBe(false);
    expect(older["firstTextMs"]).toBeNull();

    // a newer ship trace is not the latest turn
    traces = [trace("ship", false, 5000, 350), trace("user", true, 500, 410)];
    const ship = await call();
    expect(ship["ttfaMs"]).toBe(511);
    expect(ship["latestTyped"]).toBe(false);

    // attached mode has no traces at all: the time main noted for a typed turn decides
    traces = [];
    notedTypedAt = 5000;
    const attachedTyped = await call();
    expect(attachedTyped["ttfaMs"]).toBeNull();
    expect(attachedTyped["latestTyped"]).toBe(true);
    expect(attachedTyped["heardFrom"]).toBeUndefined();
    expect(attachedTyped["firstTextMs"]).toBeNull();
    // ... and a spoken turn that began after it is the latest again
    notedTypedAt = 900;
    const attachedSpoken = await call();
    expect(attachedSpoken["ttfaMs"]).toBe(511);
    expect(attachedSpoken["latestTyped"]).toBe(false);
    notedTypedAt = undefined;

    // a budget stop shows only while its turn is the latest turn
    const budget = { kind: "typed", limitMs: 30000, usedMs: 31200, stoppedAt: 1, notStarted: ["a", "b"] };
    traces = [{ ...(trace("user", false, 5000, 350) as object), budget }];
    const typedStop = await call();
    expect(typedStop["budgetStop"]).toEqual({
      kind: "typed",
      limitMs: 30000,
      usedMs: 31200,
      notStarted: ["a", "b"],
    });
    // a newer typed turn without a budget hides the older stopped one
    traces = [trace("user", false, 6000, 350), { ...(trace("user", false, 5000, 350) as object), budget }];
    expect((await call())["budgetStop"] ?? null).toBeNull();
    // a stopped spoken turn older than the newest spoken record is hidden ...
    traces = [{ ...(trace("user", true, 500, 410) as object), budget: { ...budget, kind: "spoken" } }];
    expect((await call())["budgetStop"] ?? null).toBeNull();
    // ... and one at or after it shows
    traces = [{ ...(trace("user", true, 1011, 410) as object), budget: { ...budget, kind: "spoken" } }];
    expect(((await call())["budgetStop"] as { kind: string }).kind).toBe("spoken");
    // a stopped typed turn older than the newest spoken record is not the latest
    traces = [{ ...(trace("user", false, 500, 350) as object), budget }];
    expect((await call())["budgetStop"] ?? null).toBeNull();

    // no record and a fallback-able trace: the old firstWord + tts sum is gone
    const bare = { ...deps, latestTtfaMs: () => null, hearing: () => ({ latest: () => undefined, recent: () => [], latestTypedAt: () => undefined }) };
    handlers.clear();
    registerCompanionSoulIpc(bare as never);
    traces = [spokenTrace(true, 410)];
    const none = await call();
    expect(none["ttfaMs"]).toBeNull();
    expect(none["recentHearing"]).toEqual([]);
  });

  it("wires Controls Island stage:set-hologram-shader and stage:set-live-subtitles strictly for mainWindow", async () => {
    const dir = await makeTempDir("astra-p3-stage-ipc-");
    const onListeners = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

    vi.doMock("electron", () => ({
      ipcMain: {
        handle: vi.fn(),
        on: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
          onListeners.set(channel, listener);
        },
      },
      clipboard: { writeText: vi.fn() },
      dialog: { showOpenDialog: vi.fn(), showMessageBox: vi.fn() },
      shell: { openExternal: vi.fn() },
    }));

    const { registerDesktopIpc } = await import("../src/main/desktopIpc.ts");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    const TRUSTED_MAIN = { sender: "main-win" };
    const OTHER_WIN = { sender: "rogue-win" };
    const hologramCalls: boolean[] = [];
    const subtitleCalls: boolean[] = [];

    registerDesktopIpc({
      config,
      fromMainWindow: (ev) => (ev as unknown) === TRUSTED_MAIN,
      appState: () => ({}) as never,
      sendPresence: vi.fn(),
      resetTyped: vi.fn(),
      noteTyped: vi.fn(),
      brain: () => null,
      archive: () => null,
      voice: {
        setListening: vi.fn(),
        feedAudio: vi.fn(),
        setSpeakerPlaying: vi.fn(),
        ackPlaybackStart: vi.fn(),
        stopSpeaking: vi.fn(),
      } as never,
      interruptBrain: vi.fn(),
      resizeWindow: vi.fn(),
      setHologramShaderEnabled: (enabled) => {
        hologramCalls.push(enabled);
      },
      setLiveSubtitlesEnabled: (enabled) => {
        subtitleCalls.push(enabled);
      },
      openSettings: vi.fn(),
      importModel: vi.fn(async () => undefined),
    });

    const holoFn = onListeners.get("stage:set-hologram-shader");
    const subsFn = onListeners.get("stage:set-live-subtitles");
    if (!holoFn || !subsFn) throw new Error("Missing stage Controls Island IPC handlers");

    // Untrusted windows and non-boolean payloads are ignored fail-closed.
    holoFn(OTHER_WIN, true);
    subsFn(OTHER_WIN, true);
    holoFn(TRUSTED_MAIN, "true");
    subsFn(TRUSTED_MAIN, 1);
    expect(hologramCalls).toEqual([]);
    expect(subtitleCalls).toEqual([]);

    // Trusted mainWindow booleans dispatch cleanly.
    holoFn(TRUSTED_MAIN, true);
    holoFn(TRUSTED_MAIN, false);
    subsFn(TRUSTED_MAIN, true);
    subsFn(TRUSTED_MAIN, false);
    expect(hologramCalls).toEqual([true, false]);
    expect(subtitleCalls).toEqual([true, false]);

    // Verify main/index.ts + bootstrap/attachedAndDesktopEvents.ts wire both callbacks with lock + handsOff/fullscreen guards.
    const mainIndexSrc = await readFile(join(ROOT, "src", "main", "index.ts"), "utf8");
    const mainDesktopEventsSrc = await readFile(
      join(ROOT, "src", "main", "bootstrap", "attachedAndDesktopEvents.ts"),
      "utf8",
    );
    expect(mainIndexSrc).toContain("buildDesktopIpcExtraHandlers");
    expect(mainDesktopEventsSrc).toContain("setHologramShaderEnabled: async (enabled)");
    expect(mainDesktopEventsSrc).toContain("setLiveSubtitlesEnabled: async (enabled)");
    expect(mainDesktopEventsSrc).toContain(
      "if (enabled && (config.value.handsOff || deps.isFullscreenGameActive()))",
    );
  });

  it("wires Track 4 A-8 VmcBridge IPC with window/lock/handsOff fail-closed enforcement and support-bundle parity", async () => {
    const bridge = new VmcBridge({ handsOff: false });
    cleanups.push(() => bridge.close());

    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const fakeIpc = {
      handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
        handlers.set(channel, listener);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
    };

    const TRUSTED_SETTINGS = { sender: "settings-win" };
    const OTHER_WIN = { sender: "untrusted" };
    let locked = false;
    let handsOff = false;

    const reg = registerVmcBridgeIpc(fakeIpc, {
      bridge,
      fromTrustedWindow: (event) => event === TRUSTED_SETTINGS,
      assertDataUnlocked: (label) => {
        if (locked) throw new Error(`Locked before ${label}.`);
      },
      isHandsOff: () => handsOff,
    });
    cleanups.push(() => reg.dispose());

    const invoke = async <T = unknown>(channel: string, event: unknown, arg?: unknown): Promise<T> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing VMC channel ${channel}`);
      return (await fn(event, arg)) as T;
    };

    // 1. Untrusted window rejected.
    await expect(invoke(VMC_BRIDGE_CHANNELS.status, OTHER_WIN)).rejects.toThrow(
      /Not allowed from here/i,
    );

    // 2. Locked vault rejected fail-closed on mutating calls.
    locked = true;
    await expect(
      invoke(VMC_BRIDGE_CHANNELS.setEnabled, TRUSTED_SETTINGS, { enabled: true }),
    ).rejects.toThrow(/Locked/i);
    locked = false;

    // 3. Rejects non-loopback VMC targets fail-closed.
    await expect(
      invoke(VMC_BRIDGE_CHANNELS.configure, TRUSTED_SETTINGS, { vmcHost: "192.168.1.50" }),
    ).rejects.toThrow(/loopback/i);

    // 4. Enables loopback VMC, hides VTS token from status, and hard-stops immediately on handsOff.
    await invoke(VMC_BRIDGE_CHANNELS.configure, TRUSTED_SETTINGS, {
      vmcHost: "127.0.0.1",
      vmcPort: 39539,
      vtsAuthToken: "secret-vts-token-never-expose",
    });
    const enabledStatus = await invoke<{
      enabled: boolean;
      vtsTarget: { hasAuthToken: boolean };
    }>(VMC_BRIDGE_CHANNELS.setEnabled, TRUSTED_SETTINGS, { enabled: true });
    expect(enabledStatus.enabled).toBe(true);
    expect(enabledStatus.vtsTarget.hasAuthToken).toBe(true);
    expect(JSON.stringify(enabledStatus)).not.toContain("secret-vts-token-never-expose");

    // Flipping handsOff forces fail-closed refusal AND hard-stops the live bridge.
    handsOff = true;
    await expect(
      invoke(VMC_BRIDGE_CHANNELS.sendFrame, TRUSTED_SETTINGS, { blink: 0.5 }),
    ).rejects.toThrow(/handsOff/i);
    const stoppedStatus = await invoke<{
      enabled: boolean;
      handsOff: boolean;
      vmcTarget: { active: boolean };
    }>(VMC_BRIDGE_CHANNELS.status, TRUSTED_SETTINGS);
    expect(stoppedStatus.enabled).toBe(false);
    expect(stoppedStatus.handsOff).toBe(true);
    expect(stoppedStatus.vmcTarget.active).toBe(false);

    // 5. Support-bundle redaction list & main/index.ts + bootstrap/workbenchAndTrayDeps.ts parity.
    expect(FORBIDDEN_BUNDLE_FIELDS).toContain("vtsAuthToken");
    const mainIndexSrc = await readFile(join(ROOT, "src", "main", "index.ts"), "utf8");
    const workbenchTrayDepsSrc = await readFile(
      join(ROOT, "src", "main", "bootstrap", "workbenchAndTrayDeps.ts"),
      "utf8",
    );
    expect(mainIndexSrc + "\n" + workbenchTrayDepsSrc).toContain("registerVmcBridgeIpc");
    expect(mainIndexSrc).toContain("vmcBridge?.setHandsOff(off)");
    expect(mainIndexSrc).toContain("vmcBridgeIpc?.dispose()");
    expect(mainIndexSrc).toContain("activeVmcBridge.close()");
  });

  it("wires Track 5 Tailscale Mesh IPC with trusted-window guard, strict pinning, and pure-TS SVG QR", async () => {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

    vi.doMock("electron", () => ({
      ipcMain: {
        handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
          handlers.set(channel, listener);
        },
        removeHandler: (channel: string) => {
          handlers.delete(channel);
        },
      },
    }));

    const { registerTailscaleMeshIpc } = await import("../src/main/tailscaleMeshIpc.ts");
    const TRUSTED_SETTINGS = { sender: "settings-win" };
    const OTHER_WIN = { sender: "untrusted" };
    const validFp = "A1B2C3D4E5F60718293A4B5C6D7E8F90A1B2C3D4E5F60718293A4B5C6D7E8F90";

    registerTailscaleMeshIpc({
      station: () =>
        ({
          running: true,
          fingerprint: () => validFp,
          addresses: () => ["https://workstation.tail1234.ts.net:47821"],
          beginPairing: () => ({ code: "739201", expiresAt: Date.now() + 180_000 }),
        }) as never,
      fromTrustedWindow: (ev) => (ev as unknown) === TRUSTED_SETTINGS,
    });

    const invoke = async <T = unknown>(channel: string, event: unknown, arg?: unknown): Promise<T> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing mesh channel ${channel}`);
      return (await fn(event, arg)) as T;
    };

    // Untrusted window rejected fail-closed.
    await expect(invoke(TAILSCALE_MESH_IPC.discover, OTHER_WIN)).rejects.toThrow(
      /Not allowed from here/i,
    );

    // Unpinned Tailscale CGNAT IP rejected fail-closed.
    const unpinned = await invoke<{ ok: boolean; code?: string }>(
      TAILSCALE_MESH_IPC.validate,
      TRUSTED_SETTINGS,
      { addr: "https://100.64.10.20:47821", mesh: "tailscale" },
    );
    expect(unpinned.ok).toBe(false);
    expect(unpinned.code).toBe("missing-cert-fingerprint");

    // Pinned MagicDNS endpoint produces pure-TS QR matrix + astranavi://pair-mesh deep link.
    const paired = await invoke<{
      ok: boolean;
      deepLink?: string;
      qrMatrix?: { size: number; rows: readonly string[] };
    }>(TAILSCALE_MESH_IPC.createPairing, TRUSTED_SETTINGS, {
      addr: "https://workstation.tail1234.ts.net:47821",
      mesh: "tailscale",
    });
    expect(paired.ok).toBe(true);
    expect(paired.deepLink).toContain("astranavi://pair-mesh?");
    expect(paired.qrMatrix?.size ?? 0).toBeGreaterThanOrEqual(21);
  });

  it("[BLOCKER-1] stops VmcBridge immediately and emits a neutral UDP OSC bundle when daemon RPC handsOff.set({ off: true }) runs", async () => {
    const dir = await makeTempDir("astra-p3-vmc-handsoff-");
    const udpReceiver = createSocket("udp4");
    const receivedPackets: Buffer[] = [];
    const packetWaiters: Array<() => void> = [];

    udpReceiver.on("message", (msg) => {
      receivedPackets.push(Buffer.from(msg));
      while (packetWaiters.length > 0) {
        packetWaiters.shift()?.();
      }
    });
    await new Promise<void>((resolveBind, rejectBind) => {
      udpReceiver.once("error", rejectBind);
      udpReceiver.bind(0, "127.0.0.1", () => resolveBind());
    });
    cleanups.push(
      () =>
        new Promise<void>((resolveClose) => {
          try {
            udpReceiver.close(() => resolveClose());
          } catch {
            resolveClose();
          }
        }),
    );

    const udpPort = udpReceiver.address().port;
    const waitForPacketCount = async (targetCount: number, timeoutMs = 2_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (receivedPackets.length < targetCount) {
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for ${targetCount} UDP OSC packets (got ${receivedPackets.length}).`,
          );
        }
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(resolveWait, 25);
          packetWaiters.push(() => {
            clearTimeout(timer);
            resolveWait();
          });
        });
      }
    };

    const bridge = new VmcBridge({
      initialConfig: {
        enabled: true,
        mode: "vmc",
        vmcHost: "127.0.0.1",
        vmcPort: udpPort,
        sendNeutralOnStop: true,
      },
      handsOff: false,
    });
    cleanups.push(() => bridge.close());

    let presenceFired = 0;
    const daemon = new AstraDaemon({
      dataDirOverride: join(dir, "data"),
      workspaceDirOverride: join(dir, "workspace"),
      cacheDirOverride: join(dir, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "p3-blocker1-passphrase",
      uiBridge: {
        onPresenceChanged: () => {
          presenceFired += 1;
          const off = daemon.getConfigStore().value.handsOff === true;
          if (off || bridge.getStatus().handsOff !== off) {
            void bridge.setHandsOff(off).catch(() => undefined);
          }
        },
      },
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // Stream one active non-neutral avatar pose frame over loopback UDP.
    const sent = await bridge.sendFrame({
      head: { yaw: 0.4, pitch: -0.2, roll: 0.1 },
      blink: 0.75,
      visemes: { A: 0.8 },
    });
    expect(sent.ok).toBe(true);
    await waitForPacketCount(1);
    expect(bridge.getStatus().vmcTarget.active).toBe(true);

    // Flip handsOff via daemon RPC with ZERO follow-up vmc-bridge:* IPC calls.
    const beforeCount = receivedPackets.length;
    const rpcRes = (await daemon.invokeRpc("handsOff.set", { off: true })) as {
      ok: boolean;
      handsOff: boolean;
    };
    expect(rpcRes).toEqual({ ok: true, handsOff: true });
    expect(presenceFired).toBeGreaterThan(0);

    // Neutral UDP OSC bundle must arrive immediately and bridge sockets must close.
    await waitForPacketCount(beforeCount + 1);
    const neutralPacket = receivedPackets[receivedPackets.length - 1];
    if (!neutralPacket) throw new Error("Expected neutral UDP OSC bundle");
    const decoded = decodeOscPacket(neutralPacket);
    expect(decoded.kind).toBe("bundle");
    if (decoded.kind === "bundle") {
      const messages = decoded.elements.filter((el) => el.kind === "message");
      const blendVals = messages.filter((m) => m.address === "/VMC/Ext/Blend/Val");
      expect(blendVals.length).toBeGreaterThan(0);
      for (const msg of blendVals) {
        expect(msg.args[1]).toEqual({ type: "f", value: 0 });
      }
      expect(messages.some((m) => m.address === "/VMC/Ext/Blend/Apply")).toBe(true);
    }

    // Confirm bridge is immediately stopped/closed with no follow-up vmc-bridge:* calls.
    await vi.waitFor(() => {
      const status = bridge.getStatus();
      expect(status.enabled).toBe(false);
      expect(status.handsOff).toBe(true);
      expect(status.vmcTarget.active).toBe(false);
    });

    // Verify src/main/index.ts + bootstrap/desktopLifecycleHelpers.ts wire syncHandsOffConsumers in both onPresenceChanged and refreshAttachedSnapshots.
    const mainIndexSrc = await readFile(join(ROOT, "src", "main", "index.ts"), "utf8");
    const desktopLifecycleSrc = await readFile(
      join(ROOT, "src", "main", "bootstrap", "desktopLifecycleHelpers.ts"),
      "utf8",
    );
    expect(mainIndexSrc).toContain("function syncHandsOffConsumers(off: boolean)");
    expect(mainIndexSrc).toContain("syncHandsOffConsumers(config.value.handsOff === true);");
    expect(mainIndexSrc).toContain("refreshAttachedSnapshotsHelper");
    expect(desktopLifecycleSrc).toMatch(
      /syncHandsOffConsumers\(\s*deps\.config\.value\.handsOff === true \|\| deps\.getAttachedPresence\(\)\?\.handsOff === true/,
    );
  });

  it("[BLOCKER-2 + MINOR-1 + MINOR-2] wires attached-mode coach.action stop, safety.audit cost summary, and dailyRituals.status openLoops fallback accurately", async () => {
    const dir = await makeTempDir("astra-p3-attached-ipc-");
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

    vi.doMock("electron", () => ({
      ipcMain: {
        handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
          handlers.set(channel, listener);
        },
        on: vi.fn(),
        removeHandler: (channel: string) => {
          handlers.delete(channel);
        },
      },
      dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
    }));

    const { registerCloudCascadeIpc } = await import("../src/main/settingsHandlers/cloudCascadeIpc.ts");
    const { registerCompanionSoulIpc } = await import(
      "../src/main/settingsHandlers/companionSoulIpc.ts"
    );
    const { registerMissionRecoveryIpc } = await import(
      "../src/main/settingsHandlers/missionRecoveryIpc.ts"
    );

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    const rpcCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let coachStopBehavior: "ok" | "refused" | "throw" = "ok";
    const fakeAttachedClient = {
      call: async <T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> => {
        rpcCalls.push({ method, params });
        if (method === "coach.action") {
          if (coachStopBehavior === "throw") throw new Error("Daemon unreachable");
          return { ok: coachStopBehavior === "ok" } as T;
        }
        if (method === "safety.audit") {
          return {
            ok: true,
            entries: [
              {
                at: "2026-12-07T20:10:00.000Z",
                disclosedDataKinds: ["prompt", CLOUD_PROFILE_CARD_DISCLOSED_KIND],
              },
              {
                at: "2026-12-07T20:05:00.000Z",
                disclosedDataKinds: ["prompt"],
              },
            ],
            summary: {
              byProvider: { openai: { calls: 2 } },
              blockedCount: 1,
              totalCostUsd: 0.0042,
            },
          } as T;
        }
        if (method === "dailyRituals.status") {
          return {
            config: {
              morningBriefingEnabled: true,
              eodWrapUpEnabled: false,
              milestoneCallbacksEnabled: true,
              gameLullBanterEnabled: false,
              morningWindow: { startHour: 6, endHour: 12 },
              eodWindow: { startHour: 17, endHour: 23 },
            },
            scrapbook: [],
            daysTogether: 42,
            // Daemon returns `openLoops` array (not `openLoopsCount`).
            openLoops: [{ id: "loop-1" }, { id: "loop-2" }, { id: "loop-3" }],
          } as T;
        }
        throw new Error(`Unexpected RPC method: ${method}`);
      },
    };

    const TRUSTED_EVENT = { sender: "settings-win" };
    const assertSettingsWindow = (event: unknown): void => {
      if (event !== TRUSTED_EVENT) throw new Error("Not allowed from here.");
    };

    registerMissionRecoveryIpc({
      config,
      assertSettingsWindow: assertSettingsWindow as never,
      assertDataUnlocked: () => undefined,
      getSettingsWindow: () => null,
      settingsView: () => ({}) as never,
      sendWindowsAgentStatus: vi.fn(),
      guidedCoach: () => null,
      attachedClient: () => fakeAttachedClient,
    });

    registerCloudCascadeIpc({
      config,
      assertSettingsWindow: assertSettingsWindow as never,
      assertDataUnlocked: () => undefined,
      isDataLocked: () => false,
      settingsView: () => ({}) as never,
      engine: () => null,
      chooseBrain: vi.fn(),
      costAudit: () => null,
      attachedClient: () => fakeAttachedClient,
      sendDownloadProgress: vi.fn(),
      sendCustomBrainDownloadProgress: vi.fn(),
      rebuildTrayMenu: vi.fn(),
    });

    registerCompanionSoulIpc({
      config,
      assertSettingsWindow: assertSettingsWindow as never,
      assertDataUnlocked: () => undefined,
      getSettingsWindow: () => null,
      settingsView: () => ({}) as never,
      memoryStore: () => null,
      dailyRituals: () => null,
      attachedClient: () => fakeAttachedClient,
      dataDir: () => dir,
      workspaceDir: () => dir,
    });

    const invoke = async <T = unknown>(channel: string, arg?: unknown): Promise<T> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler ${channel}`);
      return (await fn(TRUSTED_EVENT, arg)) as T;
    };

    // BLOCKER-2: calls "coach.action" with { action: "stop" } and never fakes { stopped: true } on refusal/failure.
    coachStopBehavior = "ok";
    expect(await invoke("settings:guided-coach-stop")).toEqual({ stopped: true });
    expect(rpcCalls.at(-1)).toEqual({ method: "coach.action", params: { action: "stop" } });

    coachStopBehavior = "refused";
    expect(await invoke("settings:guided-coach-stop")).toEqual({ stopped: false });

    coachStopBehavior = "throw";
    expect(await invoke("settings:guided-coach-stop")).toEqual({ stopped: false });
    expect(rpcCalls.some((c) => c.method === "coach.stop")).toBe(false);

    // MINOR-1: calls "safety.audit" with { limit: 500 } and computes Cloud Profile Card disclosures.
    const audit = await invoke<{
      offMachineCalls: number;
      blockedCalls: number;
      estimatedCostUsd: number;
      cloudProfileCardDisclosures: number;
      lastDisclosedAt: string | null;
    }>("settings:cost-audit-summary");
    expect(rpcCalls.at(-1)).toEqual({ method: "safety.audit", params: { limit: 500 } });
    expect(audit).toMatchObject({
      offMachineCalls: 2,
      blockedCalls: 1,
      estimatedCostUsd: 0.0042,
      cloudProfileCardDisclosures: 1,
      lastDisclosedAt: "2026-12-07T20:10:00.000Z",
    });

    // MINOR-2: computes openLoopsCount from `openLoops.length` when attached daemon returns `openLoops`.
    const rituals = await invoke<{ daysTogether: number; openLoopsCount: number }>(
      "settings:daily-rituals-status",
    );
    expect(rituals.daysTogether).toBe(42);
    expect(rituals.openLoopsCount).toBe(3);
  });

  it("[MINOR-3 + MINOR-4] enforces uniform parity card grid layout and Controls Island quick pills beside each other", async () => {
    const settingsCss = await readFile(join(ROOT, "src", "renderer", "src", "settings.css"), "utf8");
    const stageCss = await readFile(join(ROOT, "src", "renderer", "src", "style.css"), "utf8");

    expect(settingsCss).toMatch(/\.mesh-parity-matrix\s*\{[\s\S]*display:\s*grid;/);
    expect(settingsCss).toMatch(/\.mesh-parity-card\s*\{[\s\S]*flex-direction:\s*column;/);
    // One row at the usual text size; at a larger one a pill goes below instead of out of sight.
    expect(stageCss).toMatch(/\.controls-island-pills\s*\{\s*display:\s*flex;\s*flex-wrap:\s*wrap;/);
    expect(stageCss).toMatch(/\.ci-pill\s*\{[\s\S]*white-space:\s*nowrap;/);
  });
});
