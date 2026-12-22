import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntiCheatBoundaryGuard } from "../src/core/antiCheatGuard.ts";
import { Brain } from "../src/core/brain.ts";
import { CompanionStateStore } from "../src/core/companionState.ts";
import { ConfigStore } from "../src/core/config.ts";
import { CONTEXT_PULSE_MARK, SemanticContextPulse } from "../src/core/contextPulse.ts";
import {
  canClearContextPulseTaintForNextTurn,
  evaluateContextPulseTurnPolicy,
  hasContextPulseInHistory,
} from "../src/core/contextPulseTaint.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { GuidedCoach, GuidedCoachBlockedError } from "../src/core/guidedCoachCore.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { MISSION_LEASE_FILENAME } from "../src/core/missionLease.ts";
import { OpenLoopTracker } from "../src/core/openLoops.ts";
import { keptAcrossRestore, PROFILE_STATE_FILES } from "../src/core/profileBackup.ts";
import { MIB, ResourceGovernor } from "../src/core/resourceGovernor.ts";
import { SemanticResolver } from "../src/core/semanticBridge.ts";
import { SnapshotUndoManager } from "../src/core/snapshotUndo.ts";
import { defineChatSessionFunction } from "../src/core/toolFunction.ts";
import { MoonshineV2StreamingGate } from "../src/core/voice/listener.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import { registerAutoUpdater } from "../src/main/signedUpdater.ts";
import {
  createLinuxInputRegionBackend,
  LinuxInputRegionController,
} from "../src/main/linuxInputRegion.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import {
  isSnapshotCapturedEvent,
  SNAPSHOT_CAPTURED_EVENT_TYPE,
  type SnapshotCapturedEvent,
} from "../src/shared/snapshotUndoEvents.ts";

interface StageHudTestModule {
  createLiveUndoChipsController(
    container: unknown,
    options: {
      onUndo: (snapshotId: string) => Promise<{
        ok: boolean;
        restoredCount?: number;
        message?: string;
      }>;
    },
  ): {
    pushSnapshot(event: SnapshotCapturedEvent): boolean;
    listIds(): string[];
    unmount(): void;
  };
}

const REPO_ROOT = resolve(import.meta.dirname, "..");

const tempDirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeEngine(options: {
  reply?: (prompt: string, functions: Record<string, { handler: (arg: never) => Promise<unknown> }>) => Promise<string>;
} = {}): {
  engine: LocalEngine;
  history: ChatHistoryItem[];
  capturedPrompts: string[];
} {
  let history: ChatHistoryItem[] = [];
  const capturedPrompts: string[] = [];
  let sessionLocalOnly = false;
  let lanHandoffBlocked = false;

  const engine = {
    isDownloaded: async () => true,
    isLoaded: () => true,
    meter: () => null,
    countTokens: (t: string) => Math.ceil(t.length / 4),
    sideQuestion: async () => null,
    hooks: () => null,
    wordBias: () => null,
    restingNow: () => undefined,
    unload: async () => undefined,
    dispose: async () => undefined,
    brainInfo: async () => ({ label: "stub-9b", fileName: null, onDisk: true, loaded: true }),
    isSessionLocalOnly: () => sessionLocalOnly,
    isLanOwnerHandoffBlocked: () => lanHandoffBlocked,
    markSessionLocalOnly: (opts?: { cloudOnly?: boolean }) => {
      sessionLocalOnly = true;
      if (opts?.cloudOnly !== true) lanHandoffBlocked = true;
    },
    clearSessionLocalOnly: () => {
      sessionLocalOnly = false;
      lanHandoffBlocked = false;
    },
    getHistory: () => structuredClone(history),
    setHistory: (next: ChatHistoryItem[]) => {
      history = structuredClone(next).filter((item) => item.type !== "system");
    },
    refresh: () => undefined,
    renew: () => {
      history = [];
    },
    anchor: async () => undefined,
    inferenceLocality: () => ({
      provider: "local-llama" as const,
      scope: "local-gguf" as const,
      host: null,
      leavesMachine: false,
      label: "Local GGUF",
    }),
    effectiveLocality: () => ({
      provider: "local-llama" as const,
      scope: "local-gguf" as const,
      host: null,
      leavesMachine: false,
      label: "Local GGUF",
    }),
    session: async () => ({
      prompt: async (
        promptText: string,
        opts?: {
          functions?: Record<string, { handler: (arg: never) => Promise<unknown> }>;
          onTextChunk?: (chunk: string) => void;
        },
      ) => {
        capturedPrompts.push(promptText);
        history.push({ type: "user", text: promptText });
        const text = options.reply
          ? await options.reply(promptText, opts?.functions ?? {})
          : "All set.";
        opts?.onTextChunk?.(text);
        history.push({ type: "model", response: [text] });
        return text;
      },
      decide: async () => ({ claimed: { value: 0 } }),
    }),
  } as unknown as LocalEngine;

  return { engine, history, capturedPrompts };
}

function makeEnv(workspace: string): EnvironmentFacts {
  return {
    osName: "Linux",
    desktop: "KDE",
    userName: "Captain",
    home: workspace,
    workspace,
    commands: new Set(),
  };
}

describe("Phase 4 Cross-Track Integration Wiring", () => {
  it("1. Brain snapshotBeforeChange emits SnapshotCapturedEvent -> Stage Quick-Undo chip restores modified file", async () => {
    const dir = await makeTempDir("p4-int-snap-");
    const workspace = join(dir, "workspace");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(workspace, { recursive: true });
    const targetFile = join(workspace, "notes.txt");
    await writeFile(targetFile, "original safe text\n", "utf8");

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();
    const snapshotUndo = new SnapshotUndoManager({
      snapshotRoot: join(dir, "snapshots"),
      unsealedForTestsOnly: true,
    });

    const events: BrainEvent[] = [];
    const { engine } = makeFakeEngine({
      reply: async (_prompt, functions) => {
        const writeFn = functions["write_file"];
        if (writeFn) {
          await writeFn.handler({
            path: "notes.txt",
            content: "overwritten text\n",
          } as never);
        }
        return "Updated notes.txt.";
      },
    });

    const brain = new Brain({
      config,
      memory,
      environment: makeEnv(workspace),
      engine,
      historyFile: join(dir, "history.json"),
      snapshotUndo,
      emit: (ev) => events.push(ev),
    });
    cleanups.push(() => brain.dispose());

    await brain.send("Update notes.txt with overwritten text");
    await brain.whenIdle();

    expect(await readFile(targetFile, "utf8")).toBe("overwritten text\n");
    const snapEvents = events.filter(isSnapshotCapturedEvent);
    expect(snapEvents.length).toBe(1);
    const snapEv = snapEvents[0];
    if (!snapEv) throw new Error("Expected SnapshotCapturedEvent");
    expect(snapEv.type).toBe(SNAPSHOT_CAPTURED_EVENT_TYPE);
    expect(snapEv.tool).toBe("write_file");
    expect(snapEv.paths.some((p) => p.endsWith("notes.txt"))).toBe(true);

    // Feed emitted event straight into Stage's #live-footer Quick-Undo controller
    const win = new Window();
    const g = globalThis as Record<string, unknown>;
    const prevDoc = g["document"];
    g["document"] = win.document;
    cleanups.push(() => {
      g["document"] = prevDoc;
      void win.close();
    });

    const stageHudPath = "../src/renderer/src/stageHud.ts";
    const hudMod = (await import(stageHudPath)) as StageHudTestModule;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    // The undo the chip starts, to wait for all of it: it restores the file first and then
    // saves the snapshot's record as undone, and a test that ended on the restored file had
    // its folder removed while that save was still renaming its new copy into place.
    const undos: Promise<{ ok: boolean; restoredCount: number; message?: string }>[] = [];
    const undoCtrl = hudMod.createLiveUndoChipsController(container, {
      onUndo: (snapshotId) => {
        const undoing = snapshotUndo.undo(snapshotId).then((res) => ({
          ok: res.ok,
          restoredCount: res.restoredPaths.length,
          ...(res.error !== undefined ? { message: res.error } : {}),
        }));
        undos.push(undoing);
        return undoing;
      },
    });
    cleanups.push(() => undoCtrl.unmount());

    undoCtrl.pushSnapshot(snapEv);
    expect(undoCtrl.listIds()).toEqual([snapEv.snapshotId]);
    const btn = container.querySelector("button");
    expect(btn).not.toBeNull();
    btn?.click();

    await vi.waitFor(() => expect(undos).toHaveLength(1));
    expect(await undos[0]).toEqual({ ok: true, restoredCount: 1 });
    expect(await readFile(targetFile, "utf8")).toBe("original safe text\n");
  });

  it("2. CompanionState.toStagePresenceEnums() stays strictly enum-only (NEVER leaks recentTopic) and main/index.ts uses it", async () => {
    const dir = await makeTempDir("p4-int-enums-");
    const store = new CompanionStateStore(join(dir, "companion-state.json"));
    await store.load();
    await store.update({
      mood: "playful",
      energy: "bright",
      trustTier: "close",
      recentTopic: "private medical appointment notes",
      rapportStyle: "warm dry humor",
      incrementCleanTurn: true,
      readOutsideText: false,
      visualTaint: false,
      turnOfferedMcp: false,
    });

    const enums = store.toStagePresenceEnums();
    expect(Object.keys(enums).sort()).toEqual(["energy", "mood", "trustTier"]);
    expect(enums).toEqual({
      mood: "playful",
      energy: "bright",
      trustTier: "close",
    });
    expect("recentTopic" in enums).toBe(false);
    expect(JSON.stringify(enums)).not.toContain("medical");

    const mainSource = readFileSync(join(REPO_ROOT, "src/main/index.ts"), "utf8");
    expect(mainSource).toContain("toStagePresenceEnums()");
    expect(mainSource).toContain('"stage:companion-state-enums"');
  });

  it("3. Brain contextPulseTaint enforces strict policy, runs deterministic owner cues, excises persisted pulse, and clears cleanly on Turn N+1 (failing closed on non-pulse outside text)", async () => {
    const dir = await makeTempDir("p4-int-pulse-");
    const workspace = join(dir, "workspace");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(workspace, { recursive: true });

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();
    const companionState = new CompanionStateStore(join(dir, "companion-state.json"));
    await companionState.load();
    const openLoops = new OpenLoopTracker(join(dir, "open-loops.json"));
    await openLoops.load();

    const pulse = new SemanticContextPulse({
      enabled: true,
      browserAllowlist: () => ["https://docs.example.org"],
      nonceGenerator: () => "deadbeef0001",
    });
    cleanups.push(() => pulse.dispose());
    pulse.updateBrowserContext({
      url: "https://docs.example.org/rust-guide",
      title: "Rust Cargo Guide",
    });

    const { engine, capturedPrompts } = makeFakeEngine({
      reply: async () => "Let's check that Cargo build together.",
    });

    const brain = new Brain({
      config,
      memory,
      companionState,
      openLoops,
      contextPulse: pulse,
      environment: makeEnv(workspace),
      engine,
      historyFile: join(dir, "history.json"),
      emit: () => undefined,
    });
    cleanups.push(() => brain.dispose());

    // Turn 1: Pulse active -> injected into aside, taint latched, deterministic owner cues applied,
    // LLM-derived mood/topic writes blocked, and persisted history excised of [context-pulse]!
    await brain.send("I need to finish the Cargo release checklist tomorrow.");
    await brain.whenIdle();

    expect(capturedPrompts[0]).toContain(CONTEXT_PULSE_MARK);
    expect(brain.getContextTaintState().readOutsideText).toBe(true);
    expect(brain.getSessionPrivacyState().contextPulseTaint).toBe(true);

    // Policy proof on pulse turn
    const policy = evaluateContextPulseTurnPolicy({
      contextPulseTaint: true,
      replyText: "Let's check that Cargo build together.",
    });
    expect(policy.policyContext.readOutsideText).toBe(true);
    expect(policy.learner.reply).toBeNull();
    expect(policy.archive.outside).toBe(true);
    expect(policy.cacheBypassActive).toBe(true);
    expect(policy.grantBlocked).toBe(true);
    expect(policy.llmCompanionWriteBlocked).toBe(true);

    // Deterministic pre-LLM counter incremented, but LLM-derived recentTopic stayed null!
    expect(companionState.snapshot().cleanTurnCount).toBe(1);
    expect(companionState.snapshot().recentTopic).toBeNull();
    expect(openLoops.listActive().length).toBeGreaterThanOrEqual(1);

    // Persisted history has ZERO surviving [context-pulse] or <untrusted_context_*> markers
    expect(hasContextPulseInHistory(engine.getHistory())).toBe(false);
    expect(
      canClearContextPulseTaintForNextTurn({
        history: engine.getHistory(),
        nextTurnHasPulse: false,
      }).canClear,
    ).toBe(true);

    // Turn 2: Pulse OFF, zero outside text -> Turn N+1 clears contextPulseTaint cleanly & runs clean synthesis
    pulse.setEnabled(false);
    await brain.send("We finally shipped the clean desktop build, awesome!");
    await brain.whenIdle();

    expect(brain.getSessionPrivacyState().contextPulseTaint).toBe(false);
    expect(brain.getContextTaintState().readOutsideText).toBe(false);
    expect(companionState.snapshot().cleanTurnCount).toBe(2);

    // Fail-closed proof: if non-pulse outside text occurs alongside pulse, Turn N+1 MUST NOT clear taint
    pulse.setEnabled(true);
    brain.noteDroppedOutsideText();
    await brain.send("Check this dropped file too.");
    await brain.whenIdle();
    pulse.setEnabled(false);
    await brain.send("Clean follow-up after dropped file.");
    await brain.whenIdle();
    expect(brain.getContextTaintState().readOutsideText).toBe(true);
  });

  it("4. defineChatSessionFunction has zero eager node-llama-cpp runtime import in agentTools.ts & brain.ts, and runtime.ts drops 3s recall.warm()", () => {
    const fn = defineChatSessionFunction({
      description: "Test tool",
      params: { type: "object", properties: { q: { type: "string" } } },
      handler: async ({ q }: { q: string }) => `ok:${q}`,
    });
    expect(fn.description).toBe("Test tool");
    expect(typeof fn.handler).toBe("function");

    const agentToolsDir = join(REPO_ROOT, "src/core/agentTools");
    const agentToolsFiles = [
      join(REPO_ROOT, "src/core/agentTools.ts"),
      ...(existsSync(agentToolsDir)
        ? readdirSync(agentToolsDir)
            .filter((name) => name.endsWith(".ts"))
            .map((name) => join(agentToolsDir, name))
        : []),
    ];
    const agentToolsSrc = agentToolsFiles.map((file) => readFileSync(file, "utf8")).join("\n");
    const brainSrc = readFileSync(join(REPO_ROOT, "src/core/brain.ts"), "utf8");
    const runtimeSrc = readFileSync(join(REPO_ROOT, "src/daemon/runtime.ts"), "utf8");

    expect(agentToolsSrc).toContain('from "./toolFunction.ts"');
    expect(brainSrc).toContain('from "./toolFunction.ts"');
    // Only `import type` may reference "node-llama-cpp" in agentTools (facade + submodules) and brain.ts
    for (const src of [agentToolsSrc, brainSrc]) {
      const llamaImports = [
        ...src.matchAll(/^import\s+(?:type\s+)?(?:\{[^}]*\}|[^\n;]+?)\s+from\s+["']node-llama-cpp["'];/gm),
      ];
      expect(llamaImports.length).toBeGreaterThan(0);
      for (const m of llamaImports) {
        expect(m[0].trim().startsWith("import type ")).toBe(true);
      }
    }
    expect(runtimeSrc).not.toMatch(/addTimer\(\(\)\s*=>\s*void\s+this\.recall\?\.warm\(\)/);
  });

  it("5. registerAutoUpdater enforces voice/call/game/mission inhibitors and 15s markBootHealthy()", async () => {
    const dir = await makeTempDir("p4-int-updater-");
    const registeredChannels: string[] = [];
    const updater = registerAutoUpdater({
      currentVersion: "1.0.0",
      stagingDir: join(dir, "updates"),
      dataDir: join(dir, "data"),
      registerIpcHandle: (channel) => {
        registeredChannels.push(channel);
      },
    });
    cleanups.push(async () => {
      updater.dispose();
      // Its boot-health saves run in the background; the folder goes only after they end, or a
      // late save makes it again (seen on Windows).
      await updater.controller.whenSaved();
    });

    expect(registeredChannels).toEqual(["updater:status", "updater:check", "updater:restart"]);

    const voiceLease = updater.acquireInhibitor("voice-session", "listening");
    const gameLease = updater.acquireInhibitor("game-mode", "Elden Ring");
    const missionLease = updater.acquireInhibitor("mission-active", "Deploy");
    expect(updater.getStatus().activeInhibitors.map((i) => i.kind).sort()).toEqual([
      "game-mode",
      "mission-active",
      "voice-session",
    ]);

    voiceLease.release();
    gameLease.release();
    missionLease.release();
    expect(updater.getStatus().activeInhibitors).toEqual([]);

    updater.markBootHealthy();
    expect(updater.getStatus().rollback.rollbackRecommended).toBe(false);
    expect(updater.getStatus().rollback.consecutiveRapidCrashes).toBe(0);

    await updater.controller.whenSaved();
    const saved = JSON.parse(await readFile(join(dir, "updates", "boot-health.json"), "utf8")) as {
      consecutiveRapidCrashes?: unknown;
    };
    expect(saved.consecutiveRapidCrashes).toBe(0);
  });

  it("6. LinuxInputRegionController stays strictly input-only (never calls unpadded win.setShape())", () => {
    const appliedRects: Array<{ count: number | null }> = [];
    const backend = createLinuxInputRegionBackend({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland" },
      waylandBridge: {
        setSurfaceInputRegion: (rects) => {
          appliedRects.push({ count: rects === null ? null : rects.length });
          return true;
        },
      },
    });
    const controller = new LinuxInputRegionController({ backend, throttleMs: 100 });
    cleanups.push(() => controller.dispose());

    controller.updateFromSources({
      windowBounds: { width: 420, height: 680 },
      scaleFactor: 1,
      avatarRects: [{ x: 100, y: 120, width: 180, height: 420 }],
    });
    expect(controller.diagnostics().usesVisualSetShape).toBe(false);
    expect(appliedRects.some((r) => (r.count ?? 0) > 0)).toBe(true);

    controller.setFullPassThrough(true);
    expect(controller.diagnostics().fullPassThrough).toBe(true);
    controller.setFullPassThrough(false);
    expect(appliedRects.some((r) => r.count === null)).toBe(true);

    const mainSrc = readFileSync(join(REPO_ROOT, "src/main/index.ts"), "utf8");
    const mainCodeOnly = mainSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    expect(mainCodeOnly).toContain("LinuxInputRegionController");
    expect(mainCodeOnly).toContain("createLinuxInputRegionBackend");
    expect(mainCodeOnly).not.toMatch(/\.setShape\(/);
  });

  it("7. Grounded GuidedCoach uses SemanticResolver + read-only platformAdapter and enforces ExclusionPolicy + handsOff teardown", async () => {
    let handsOff = false;
    const highlights: Array<unknown> = [];
    const exclusionPolicy = new ExclusionPolicy({
      home: "/home/captain",
      workspace: "/home/captain/workspace",
      apps: ["1password"],
    });
    const coach = new GuidedCoach({
      antiCheatGuard: new AntiCheatBoundaryGuard(),
      exclusionPolicy: () => exclusionPolicy,
      semanticResolver: new SemanticResolver(),
      isHandsOff: () => handsOff,
      platformAdapter: {
        platform: "linux",
        windowManager: {
          layout: async () => ({
            width: 1920,
            height: 1080,
            windows: [
              {
                id: "win-1",
                app: "code",
                title: "Settings — Visual Studio Code",
                pid: 4242,
                fullScreen: false,
                dialog: false,
                minimized: false,
                active: true,
                x: 0,
                y: 0,
                width: 1280,
                height: 800,
              },
            ],
          }),
        },
        accessibilityTree: {
          controls: async () => ({
            window: "Settings — Visual Studio Code",
            more: 0,
            text: [],
            controls: [
              {
                n: 1,
                name: "Extensions",
                kind: "button",
                rect: { x: 12, y: 240, width: 48, height: 48 },
              },
            ],
          }),
        },
      },
      onHighlight: (payload) => highlights.push(payload),
    });
    cleanups.push(() => coach.dispose());

    const session = await coach.start("Open Extensions in Visual Studio Code");
    expect(session.active).toBe(true);
    expect(session.steps[0]?.targetVerified).toBe(true);
    expect(session.steps[0]?.targetRect).toEqual({ x: 12, y: 240, width: 48, height: 48 });

    // Flip handsOff -> immediate teardown emits null highlight
    handsOff = true;
    await coach.reanchor();
    expect(highlights.at(-1)).toBeNull();

    // Private/excluded app fails closed
    handsOff = false;
    const privateCoach = new GuidedCoach({
      exclusionPolicy: () => exclusionPolicy,
      semanticResolver: new SemanticResolver(),
      platformAdapter: {
        platform: "linux",
        windowManager: {
          layout: async () => ({
            width: 1920,
            height: 1080,
            windows: [
              {
                id: "win-pw",
                app: "1password",
                title: "1Password Vault",
                pid: 9999,
                fullScreen: false,
                dialog: false,
                minimized: false,
                active: true,
                x: 0,
                y: 0,
                width: 900,
                height: 700,
              },
            ],
          }),
        },
      },
    });
    cleanups.push(() => privateCoach.dispose());
    await expect(privateCoach.start("Unlock 1Password Vault")).rejects.toThrow(
      GuidedCoachBlockedError,
    );
  });

  it("8. Voice OnnxPoolRegistration enforces prepareAllocation LRU cap, mission-lease.enc is tracked in profileBackup, and preload purity holds", async () => {
    // 8a. OnnxVoice + MoonshineV2StreamingGate honor ResourceGovernor.onnxPool hard RAM cap via prepareAllocation -> register -> withLease -> unregister
    const gov = new ResourceGovernor({ onnxPoolMaxRamBytes: 300 * MIB });
    let evictedDummy = false;
    gov.onnxPool.register({
      id: "dummy:old-session",
      label: "Old idle ONNX session",
      owner: "other",
      executionProvider: "cpu",
      estimatedRamBytes: 200 * MIB,
      estimatedVramBytes: 0,
      priority: 1,
      dispose: () => {
        evictedDummy = true;
      },
    });

    const voice = new OnnxVoice({
      cacheDir: "/tmp/unused",
      voice: "astra",
      speed: 1,
      shareSession: false,
      resourceGovernor: gov,
      loadEngine: async () => ({
        generate: async () => ({ audio: new Float32Array(240), sampling_rate: 24_000 }),
      }),
    });
    const audio = await voice.synthesize("Hello Captain.", "en");
    expect(audio.samples.length).toBeGreaterThan(0);
    // Loading 255 MiB Kokoro inside 300 MiB cap evicted the 200 MiB idle session via prepareAllocation()!
    expect(evictedDummy).toBe(true);
    const kokoroSnap = gov.onnxPool.list().find((s) => s.id === "voice:tts:kokoro");
    expect(kokoroSnap?.owner).toBe("voice");
    expect(kokoroSnap?.activeUsers).toBe(0);
    await voice.dispose();
    expect(gov.onnxPool.has("voice:tts:kokoro")).toBe(false);

    const gate = new MoonshineV2StreamingGate({
      tier: "tiny",
      resourceGovernor: gov,
      decodeWindow: async () => "check status",
    });
    const frame = new Float32Array(512).fill(0.2);
    await gate.pushFrame(frame, 0.9);
    await gate.flush();
    const moonSnap = gov.onnxPool.list().find((s) => s.id === "voice:stt:moonshine-v2");
    expect(moonSnap?.owner).toBe("listener");
    expect(moonSnap?.activeUsers).toBe(0);
    await gate.dispose();
    expect(gov.onnxPool.has("voice:stt:moonshine-v2")).toBe(false);

    // 8b. Track 6 mission-lease.enc registered cleanly without exceeding PROFILE_STATE_FILES <= 37
    expect(MISSION_LEASE_FILENAME).toBe("mission-lease.enc");
    expect(keptAcrossRestore(MISSION_LEASE_FILENAME)).toBe(true);
    expect(PROFILE_STATE_FILES.length).toBeLessThanOrEqual(37);

    // 8c. Settings ?tab=companion launch URL & Preload Purity (zero runtime imports from ../shared/)
    const settingsIpcSrc = readFileSync(join(REPO_ROOT, "src/main/settingsIpc.ts"), "utf8");
    expect(settingsIpcSrc).toContain("/settings.html?tab=companion");

    for (const preloadFile of ["src/preload/index.ts", "src/preload/settings.ts"]) {
      const preloadSrc = readFileSync(join(REPO_ROOT, preloadFile), "utf8");
      const sharedImports = [
        ...preloadSrc.matchAll(
          /^import\s+(?:type\s+)?(?:\{[^}]*\}|[^\n;]+?)\s+from\s+["']\.\.\/shared\/[^"']+["'];/gm,
        ),
      ];
      expect(sharedImports.length).toBeGreaterThan(0);
      for (const m of sharedImports) {
        expect(m[0].trim().startsWith("import type ")).toBe(true);
      }
    }
  });
});
