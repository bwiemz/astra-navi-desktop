import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AstraDaemon } from "../../../src/daemon/runtime.ts";
import { pointerOffDesktop } from "../../helpers/pointerOffDesktop.ts";
import {
  CONTRACT_TARGETS,
  ContractMismatchError,
  assertFileExists,
  assertNoSecretsInOutput,
  createE2eSandbox,
  createLoopbackOpenAiServer,
  probeContractTarget,
  probeTargetModule,
  spawnAstraCli,
  startDaemonClient,
  type E2eSandbox,
} from "../harness.ts";

interface SpatialContextLike {
  coordinates?: { x: number; y: number };
  x?: number;
  y?: number;
  window?: { id?: string; app?: string; title?: string } | null;
  element?: {
    role?: string;
    name?: string;
    value?: string;
    preview?: string;
    bounds?: { x: number; y: number; width: number; height: number };
  } | null;
  promptContext?: string;
  summary?: string;
}

interface SpatialContextBinderLike {
  bind?(input: Record<string, unknown>): Promise<SpatialContextLike> | SpatialContextLike;
  capture?(input?: Record<string, unknown>): Promise<SpatialContextLike> | SpatialContextLike;
  bindAt?(
    x: number,
    y: number,
    input?: Record<string, unknown>,
  ): Promise<SpatialContextLike> | SpatialContextLike;
  formatForPrompt?(ctx: SpatialContextLike): string;
}

interface SpatialBindingModuleLike extends Record<string, unknown> {
  SpatialContextBinder?: new (options?: Record<string, unknown>) => SpatialContextBinderLike;
}

interface GuidedCoachStepLike {
  index?: number;
  stepIndex?: number;
  instruction?: string;
  title?: string;
  highlight?: {
    bounds?: { x: number; y: number; width: number; height: number };
    selector?: string;
  } | null;
  bounds?: { x: number; y: number; width: number; height: number } | null;
  selector?: string;
  executedMutatingAction?: boolean;
  readOnly?: boolean;
  ariaAnnouncement?: string;
  spokenDescription?: string;
  voiceHints?: readonly string[];
}

interface GuidedCoachSessionLike {
  sessionId?: string;
  task?: string;
  currentStep?: GuidedCoachStepLike;
  steps?: readonly GuidedCoachStepLike[];
  active?: boolean;
}

interface GuidedCoachLike {
  start?(
    task: string,
    options?: Record<string, unknown>,
  ): Promise<GuidedCoachSessionLike> | GuidedCoachSessionLike;
  nextStep?(sessionId?: string): Promise<GuidedCoachStepLike | null> | GuidedCoachStepLike | null;
  stop?(sessionId?: string): Promise<void> | void;
}

interface GuidedCoachModuleLike extends Record<string, unknown> {
  GuidedCoach?: new (options?: Record<string, unknown>) => GuidedCoachLike;
}

type DesktopRunnerFn = (
  program: string,
  args: readonly string[],
  timeoutMs?: number,
  stdinText?: string,
) => Promise<string>;

interface DesktopModuleLike extends Record<string, unknown> {
  windowAt: (
    scriptDir: string,
    x: number,
    y: number,
    options?: { env?: NodeJS.ProcessEnv; runner?: DesktopRunnerFn },
  ) => Promise<{ id: string; app: string; title: string } | null>;
  detectLinuxWindowBackend: (env?: NodeJS.ProcessEnv) => string;
}

interface LinuxPlatformInstanceLike {
  readonly platform: string;
  readonly windowManager: {
    windowAt: (x: number, y: number) => Promise<{ id: string; app: string; title: string } | null>;
  };
  dispose: () => void;
}

interface LinuxPlatformModuleLike extends Record<string, unknown> {
  LinuxPlatformAdapter: new (options: {
    scriptDir: string;
    env?: NodeJS.ProcessEnv;
  }) => LinuxPlatformInstanceLike;
}

interface NlmsEchoCancellerLike {
  process(micFrame: Float32Array, refFrame: Float32Array): Float32Array;
  reset(): void;
}

interface BargeInEventLike {
  fullText: string;
  heardText: string;
  spokenWordOffset: number;
  elapsedMs: number;
  ratio: number;
}

interface BargeInControllerLike {
  readonly speaking: boolean;
  beginSpeaking(text: string, durationMs: number, startedAtMs?: number): void;
  endSpeaking(): void;
  processFrame(frame: {
    speechProbability: number;
    residualRms: number;
    nowMs?: number;
  }): BargeInEventLike | null;
}

interface VoiceAecModuleLike extends Record<string, unknown> {
  BARGE_IN_FRAME_MS: number;
  BARGE_IN_TRIGGER_MS: number;
  NlmsEchoCanceller: new (options?: {
    filterLength?: number;
    stepSize?: number;
    eps?: number;
  }) => NlmsEchoCancellerLike;
  BargeInController: new (options?: {
    frameMs?: number;
    triggerMs?: number;
    speechThreshold?: number;
    minResidualRms?: number;
    onBargeIn?: (event: BargeInEventLike) => void;
  }) => BargeInControllerLike;
  computeRms: (frame: Float32Array) => number;
  computeErleDb: (mic: Float32Array, residual: Float32Array) => number;
}

interface VoiceBackendLike {
  readonly label: string;
  supports(language: string): boolean;
  warm(): Promise<void>;
  synthesize(
    sentence: string,
    language: string,
  ): Promise<{ samples: Float32Array; sampleRate: number }>;
  rest(): Promise<void>;
  dispose(): Promise<void>;
}

interface SpeakerReportLike {
  fullText: string;
  heardText: string;
  spokenWordOffset: number;
  elapsedMs: number;
}

interface SpeakerLike {
  readonly quiet: boolean;
  push(delta: string): void;
  end(): void;
  interrupt(nowMs?: number): SpeakerReportLike | null;
  stop(): void;
}

interface SpeakerModuleLike extends Record<string, unknown> {
  Speaker: new (options: {
    backend: VoiceBackendLike;
    language: string;
    onAudio: (samples: Float32Array, sampleRate: number, meta?: { text: string }) => void;
    onBargeIn?: (event: SpeakerReportLike) => void;
    onSynthesized?: (ms: number) => void;
    onError: (message: string) => void;
  }) => SpeakerLike;
}

interface AttentionSignalsLike extends Record<string, unknown> {
  gameActive: boolean;
  voiceActive: boolean;
  screenLocked: boolean;
  idleSeconds: number;
  phoneOnLan: boolean;
  activeApp?: string;
  deepFocusApps?: readonly string[];
  focusMinutes?: number;
  inMeeting?: boolean;
  fullscreenEditor?: boolean;
}

interface AttentionItemLike {
  id: string;
  kind: string;
  urgency: "critical" | "timely" | "digestible";
  text: string;
  plain?: string;
  at?: string;
}

interface AttentionDecisionLike {
  state: string;
  action: string;
  wakeGpu: boolean;
  notifyMobile: boolean;
  queuedDigestSize: number;
}

interface AttentionArbiterLike {
  readonly queuedCount: number;
  route(item: AttentionItemLike, signals: AttentionSignalsLike): AttentionDecisionLike;
  flushDigest(lead?: string): { count: number; summary: string; items: readonly unknown[] };
}

interface AttentionModuleLike extends Record<string, unknown> {
  AttentionArbiter: new (options?: Record<string, unknown>) => AttentionArbiterLike;
  deriveAttentionState: (signals: AttentionSignalsLike) => string;
}

interface InitiativeLike {
  readonly heldCount: number;
  readonly holding: boolean;
  raise(event: {
    kind: "reminder" | "mission" | "alert" | "briefing" | "routine" | "order" | "agenda";
    text: string;
    requested: boolean;
    outsideText?: boolean;
    key?: string;
    plain?: string;
  }): boolean;
  release(lead?: string | null): void;
}

interface InitiativeModuleLike extends Record<string, unknown> {
  Initiative: new (deps: {
    deliver: (text: string, options: { outsideText: boolean; plain: string }) => void;
    whenFree: () => Promise<void>;
    doNotDisturb: () => boolean;
    inGame?: () => string | null;
    attentionArbiter?: AttentionArbiterLike;
  }) => InitiativeLike;
}

interface SpeechTextModuleLike extends Record<string, unknown> {
  cleanForSpeech: (text: string) => string;
  parseProsodyScript: (
    text: string,
    options?: { lateNight?: boolean; baseDurationMs?: number },
  ) => {
    speakText: string;
    gainScale: number;
    pausesMs: number[];
    gestureHints: string[];
  };
}

interface WakeNameModuleLike extends Record<string, unknown> {
  afterWakeName: (
    heard: string,
    otherNames?: readonly string[],
    characterName?: string,
  ) => string | null;
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) {
      await sb.dispose();
    }
  }
});

function instantiateSpatialBinder(
  mod: SpatialBindingModuleLike,
  options?: Record<string, unknown>,
): SpatialContextBinderLike {
  if (typeof mod.SpatialContextBinder !== "function") {
    throw new ContractMismatchError(
      "SpatialContextBinder",
      CONTRACT_TARGETS.spatialBinding.relPath,
      "Expected SpatialContextBinder constructor export.",
    );
  }
  return new mod.SpatialContextBinder(options);
}

async function captureSpatial(
  binder: SpatialContextBinderLike,
  x: number,
  y: number,
  extra: Record<string, unknown> = {},
): Promise<SpatialContextLike> {
  if (typeof binder.bindAt === "function") {
    return await binder.bindAt(x, y, extra);
  }
  if (typeof binder.bind === "function") {
    return await binder.bind({ x, y, ...extra });
  }
  if (typeof binder.capture === "function") {
    return await binder.capture({ x, y, ...extra });
  }
  throw new ContractMismatchError(
    "SpatialContextBinder",
    CONTRACT_TARGETS.spatialBinding.relPath,
    "Expected SpatialContextBinder to implement bind(), bindAt(), or capture().",
  );
}

function instantiateGuidedCoach(
  mod: GuidedCoachModuleLike,
  options?: Record<string, unknown>,
): GuidedCoachLike {
  if (typeof mod.GuidedCoach !== "function") {
    throw new ContractMismatchError(
      "GuidedCoach",
      CONTRACT_TARGETS.guidedCoach.relPath,
      "Expected GuidedCoach constructor export.",
    );
  }
  return new mod.GuidedCoach(options);
}

describe("R7 Interaction & Accessibility — Tier 1 Feature Coverage", () => {
  // ---------------------------------------------------------------------------
  // F7.1: Point-and-Talk Spatial Binding
  // ---------------------------------------------------------------------------

  it("T1-01 [F7.1] binds active cursor coordinates, topmost window, and AT-SPI element-at-point into SpatialContext", async () => {
    const sb = await makeSandbox("r7-t1-01");
    const mod = await probeContractTarget<SpatialBindingModuleLike>(
      CONTRACT_TARGETS.spatialBinding,
    );
    const binder = instantiateSpatialBinder(mod, {
      getCursorPosition: async () => ({ x: 420, y: 310 }),
      getWindowAt: async () => ({ id: "0x200", app: "libreoffice-calc", title: "Budget.ods" }),
      getElementAtPoint: async (x: number, y: number) => ({
        role: "table_cell",
        name: "Q4 Revenue",
        value: "125000",
        bounds: { x: x - 20, y: y - 10, width: 120, height: 24 },
      }),
    });

    const ctx = await captureSpatial(binder, 420, 310, { utterance: "summarize this" });
    const boundX = ctx.coordinates?.x ?? ctx.x;
    const boundY = ctx.coordinates?.y ?? ctx.y;
    expect(boundX).toBe(420);
    expect(boundY).toBe(310);
    expect(ctx.window?.app).toBe("libreoffice-calc");
    expect(ctx.window?.title).toBe("Budget.ods");
    expect(ctx.element?.role).toBe("table_cell");
    expect(ctx.element?.name).toBe("Q4 Revenue");
    expect(ctx.element?.bounds?.width).toBe(120);
    expect(sb.tmpDir.length).toBeGreaterThan(0);
  });

  it("T1-02 [F7.1] resolves deictic utterance against captured spatial element and forwards pointerContext to daemon chat.send", async () => {
    const sb = await makeSandbox("r7-t1-02");
    const hf = (await import("@huggingface/transformers")) as {
      env: { allowRemoteModels: boolean; cacheDir: string };
    };
    const prevAllowRemote = hf.env.allowRemoteModels;
    const prevCacheDir = hf.env.cacheDir;
    hf.env.allowRemoteModels = false;
    hf.env.cacheDir = join(sb.modelsDir, "speech");
    sb.onDispose(() => {
      hf.env.allowRemoteModels = prevAllowRemote;
      hf.env.cacheDir = prevCacheDir;
    });
    const mod = await probeContractTarget<SpatialBindingModuleLike>(
      CONTRACT_TARGETS.spatialBinding,
    );
    const binder = instantiateSpatialBinder(mod, {
      getCursorPosition: async () => ({ x: 300, y: 240 }),
      getWindowAt: async () => ({ id: "win-1", app: "firefox", title: "Quarterly Report" }),
      getElementAtPoint: async () => ({
        role: "list",
        name: "Sales Breakdown",
        bounds: { x: 200, y: 200, width: 400, height: 180 },
      }),
    });

    const ctx = await captureSpatial(binder, 300, 240, { utterance: "this, but as a table" });
    const formatted =
      typeof binder.formatForPrompt === "function"
        ? binder.formatForPrompt(ctx)
        : (ctx.promptContext ?? ctx.summary ?? "");
    expect(formatted.length).toBeGreaterThan(0);

    const capturedBodies: Record<string, unknown>[] = [];
    const openAiSrv = await createLoopbackOpenAiServer(sb, (body) => {
      capturedBodies.push(body);
      return "Formatted Sales Breakdown as a table.";
    });

    const daemon = await startDaemonClient(sb, { mode: "in-process" });
    try {
      await daemon.rpc("model.bindTask", {
        taskId: "r7-point",
        provider: "openai",
        modelId: "e2e-loopback-model",
        baseUrl: `${openAiSrv.baseUrl}/v1`,
        preset: "custom",
      });

      let chatRes: Record<string, unknown>;
      try {
        chatRes = await daemon.rpc<Record<string, unknown>>("chat.send", {
          taskId: "r7-point",
          text: "this, but as a table",
          pointerContext: ctx,
        });
      } catch (err) {
        throw new ContractMismatchError(
          "AstraDaemon",
          "src/daemon/runtime.ts",
          `Expected chat.send to accept pointerContext from SpatialContextBinder: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      expect(chatRes["ok"]).toBe(true);
      expect(capturedBodies.length).toBeGreaterThanOrEqual(1);
      const serializedBodies = JSON.stringify(capturedBodies);
      if (!serializedBodies.includes("Sales Breakdown")) {
        throw new ContractMismatchError(
          "AstraDaemon",
          "src/daemon/runtime.ts",
          "chat.send silently ignored pointerContext: bound spatial element ('Sales Breakdown') was not propagated to the model prompt.",
        );
      }
      expect(serializedBodies).toMatch(/firefox|Quarterly Report/i);
    } finally {
      await daemon.stop();
    }
  });

  it("T1-03 [F7.1] LinuxPlatformAdapter.windowManager.windowAt and windowAt() resolve topmost non-minimized window under pointer coordinates", async () => {
    const sb = await makeSandbox("r7-t1-03");
    const linuxMod = await probeContractTarget<LinuxPlatformModuleLike>(
      CONTRACT_TARGETS.linuxPlatform,
    );
    const desktopMod = await probeTargetModule<DesktopModuleLike>(
      "src/core/desktop.ts",
      "Desktop",
      ["windowAt", "detectLinuxWindowBackend"],
    );

    const hyprEnv: NodeJS.ProcessEnv = {
      HYPRLAND_INSTANCE_SIGNATURE: "e2e-hypr-instance",
      XDG_SESSION_TYPE: "wayland",
    };
    expect(desktopMod.detectLinuxWindowBackend(hyprEnv)).toBe("hyprland");
    expect(desktopMod.detectLinuxWindowBackend({ XDG_SESSION_TYPE: "x11", DISPLAY: ":99" })).toBe(
      "x11",
    );

    const adapter = new linuxMod.LinuxPlatformAdapter({
      scriptDir: sb.tmpDir,
      env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":99" },
    });
    try {
      expect(adapter.platform).toBe("linux");
      expect(typeof adapter.windowManager.windowAt).toBe("function");
    } finally {
      adapter.dispose();
    }

    const hyprClients = JSON.stringify([
      {
        address: "0xaaa",
        title: "Hidden Terminal",
        class: "kitty",
        at: [100, 100],
        size: [800, 600],
        focusHistoryID: 0,
        hidden: true,
        mapped: false,
      },
      {
        address: "0xbbb",
        title: "Data Sheet",
        class: "org.libreoffice.Calc",
        at: [150, 120],
        size: [500, 400],
        focusHistoryID: 1,
        hidden: false,
        mapped: true,
      },
      {
        address: "0xccc",
        title: "Background Browser",
        class: "firefox",
        at: [0, 0],
        size: [1920, 1080],
        focusHistoryID: 2,
        hidden: false,
        mapped: true,
      },
    ]);

    const runner: DesktopRunnerFn = async (program, args) => {
      if (program === "hyprctl" && args[0] === "-j" && args[1] === "clients") return hyprClients;
      if (program === "hyprctl" && args[0] === "-j" && args[1] === "monitors") {
        return JSON.stringify([{ x: 0, y: 0, width: 1920, height: 1080 }]);
      }
      if (program === "hyprctl" && args[0] === "-j" && args[1] === "activewindow") {
        return JSON.stringify({ address: "0xbbb" });
      }
      throw new Error(`Unexpected desktop runner invocation: ${program} ${args.join(" ")}`);
    };

    const hit = await sb.scopedProcessEnv(() =>
      desktopMod.windowAt(sb.tmpDir, 250, 200, { env: hyprEnv, runner }),
    );
    expect(hit).toEqual({
      id: "0xbbb",
      app: "org.libreoffice.Calc",
      title: "Data Sheet",
    });

    const miss = await sb.scopedProcessEnv(() =>
      desktopMod.windowAt(sb.tmpDir, 2400, 1500, { env: hyprEnv, runner }),
    );
    expect(miss).toBeNull();
  });

  it("T1-04 [F7.1] SpatialContextBinder attaches element text/value preview sanitized against control characters", async () => {
    await makeSandbox("r7-t1-04");
    const mod = await probeContractTarget<SpatialBindingModuleLike>(
      CONTRACT_TARGETS.spatialBinding,
    );
    const longBody = "x".repeat(400);
    const binder = instantiateSpatialBinder(mod, {
      getCursorPosition: async () => ({ x: 100, y: 100 }),
      getWindowAt: async () => ({ id: "w1", app: "firefox", title: "Notes\u202eTitle" }),
      getElementAtPoint: async () => ({
        role: "paragraph",
        name: `Hello\u202e\u0007<b>World</b> ${longBody}`,
        value: "<script>alert(1)</script>clean-value",
        bounds: { x: 50, y: 50, width: 300, height: 40 },
      }),
    });

    const ctx = await captureSpatial(binder, 100, 100);
    const serialized = JSON.stringify(ctx);
    expect(serialized).not.toContain("\u202e");
    expect(serialized).not.toContain("\u0007");
    expect(ctx.element?.name ?? "").not.toContain("<b>");
    expect((ctx.element?.preview ?? ctx.element?.name ?? "").length).toBeLessThanOrEqual(256);
  });

  it("T1-05 [F7.1] SpatialContextBinder supports cross-platform provider abstraction (Linux AT-SPI, Win32 UIA, macOS AX)", async () => {
    await makeSandbox("r7-t1-05");
    const mod = await probeContractTarget<SpatialBindingModuleLike>(
      CONTRACT_TARGETS.spatialBinding,
    );

    const adapters = [
      { platform: "linux", role: "push_button", name: "Export CSV", app: "kate" },
      { platform: "win32", role: "Button", name: "Export CSV", app: "notepad.exe" },
      { platform: "darwin", role: "AXButton", name: "Export CSV", app: "TextEdit" },
    ];

    for (const adapter of adapters) {
      const binder = instantiateSpatialBinder(mod, {
        platform: adapter.platform,
        getCursorPosition: async () => ({ x: 120, y: 80 }),
        getWindowAt: async () => ({
          id: `${adapter.platform}-win`,
          app: adapter.app,
          title: "Doc",
        }),
        getElementAtPoint: async () => ({
          role: adapter.role,
          name: adapter.name,
          bounds: { x: 100, y: 60, width: 90, height: 32 },
        }),
      });
      const ctx = await captureSpatial(binder, 120, 80);
      expect(ctx.window?.app).toBe(adapter.app);
      expect(ctx.element?.name).toBe("Export CSV");
      expect(ctx.element?.bounds).toEqual({ x: 100, y: 60, width: 90, height: 32 });
    }
  });

  // ---------------------------------------------------------------------------
  // F7.2: Barge-In Voice + First-Class CLI
  // ---------------------------------------------------------------------------

  // The commands of the CLI against one running daemon, in two tests: each command starts Node anew
  // on the sources, about two seconds on a CI machine, and all twelve in one test came close to its limit.
  it("T1-06a [F7.2] astra CLI executes health, status and models list/bind/unbind against live daemon IPC", async () => {
    const sb = await makeSandbox("r7-t1-06a");
    const daemon = await startDaemonClient(sb, { mode: "in-process" });
    try {
      const health = await spawnAstraCli(sb, ["health", "--json"]);
      expect(health.exitCode).toBe(0);
      expect(health.json<{ via: string; ok: boolean; pid: number }>()).toMatchObject({
        via: "daemon",
        ok: true,
        pid: process.pid,
      });
      assertNoSecretsInOutput(health.stdout);

      const status = await spawnAstraCli(sb, ["status", "--json"]);
      expect(status.exitCode).toBe(0);
      expect(status.json<{ via: string; workspaceDir: string }>()).toMatchObject({
        via: "daemon",
        workspaceDir: sb.workspaceDir,
      });

      const bindRes = await spawnAstraCli(sb, [
        "models",
        "bind",
        "r7-task",
        "openai:gpt-4.1",
        "--json",
      ]);
      expect(bindRes.exitCode).toBe(0);
      expect(bindRes.json<{ taskId: string; provider: string; modelId: string }>()).toMatchObject({
        taskId: "r7-task",
        provider: "openai",
        modelId: "gpt-4.1",
      });

      const listRes = await spawnAstraCli(sb, ["models", "list", "--json"]);
      expect(listRes.exitCode).toBe(0);
      const catalog = listRes.json<{
        bindings: { taskId: string; provider: string; modelId: string }[];
      }>();
      expect(
        catalog.bindings.some(
          (b) => b.taskId === "r7-task" && b.provider === "openai" && b.modelId === "gpt-4.1",
        ),
      ).toBe(true);

      const unbindRes = await spawnAstraCli(sb, ["models", "unbind", "r7-task", "--json"]);
      expect(unbindRes.exitCode).toBe(0);
      expect(unbindRes.json<{ removed: boolean }>().removed).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  it("T1-06b [F7.2] astra CLI executes routing lock-local/allow and offline on/off/status/replay against live daemon IPC", async () => {
    const sb = await makeSandbox("r7-t1-06b");
    const daemon = await startDaemonClient(sb, { mode: "in-process" });
    try {
      const lockLocal = await spawnAstraCli(sb, [
        "routing",
        "lock-local",
        "~/finance/**",
        "--json",
      ]);
      expect(lockLocal.exitCode).toBe(0);
      const rules = lockLocal.json<{ rules: { pathGlobs?: string[]; mode: string }[] }>().rules;
      expect(
        rules.some((r) => r.mode === "local-only" && (r.pathGlobs ?? []).includes("~/finance/**")),
      ).toBe(true);

      const allowNotes = await spawnAstraCli(sb, [
        "routing",
        "allow",
        "~/notes/**",
        "cloud-redacted",
        "--json",
      ]);
      expect(allowNotes.exitCode).toBe(0);
      const updatedRules = allowNotes.json<{ rules: { pathGlobs?: string[]; mode: string }[] }>()
        .rules;
      expect(
        updatedRules.some(
          (r) => r.mode === "cloud-redacted" && (r.pathGlobs ?? []).includes("~/notes/**"),
        ),
      ).toBe(true);
      expect(
        updatedRules.some(
          (r) => r.mode === "local-only" && (r.pathGlobs ?? []).includes("~/finance/**"),
        ),
      ).toBe(true);

      const offOn = await spawnAstraCli(sb, ["offline", "on", "--json"]);
      expect(offOn.exitCode).toBe(0);
      expect(offOn.json<{ mode: string; online: boolean }>()).toMatchObject({
        mode: "offline_reduced",
      });

      const offStatus = await spawnAstraCli(sb, ["offline", "status", "--json"]);
      expect(offStatus.exitCode).toBe(0);
      expect(offStatus.json<{ mode: string }>()).toMatchObject({ mode: "offline_reduced" });

      const replayOffline = await spawnAstraCli(sb, ["offline", "replay", "--json"]);
      expect(replayOffline.exitCode).toBe(0);
      expect(
        replayOffline.json<{
          replayed: number;
          failed: number;
          remaining: number;
          skippedOffline: boolean;
        }>(),
      ).toMatchObject({
        replayed: 0,
        failed: 0,
        remaining: 0,
        skippedOffline: true,
      });

      const offOff = await spawnAstraCli(sb, ["offline", "off", "--json"]);
      expect(offOff.exitCode).toBe(0);
      expect(offOff.json<{ mode: string }>()).toMatchObject({ mode: "normal" });
      assertNoSecretsInOutput(offOff.stdout);

      const replayOnline = await spawnAstraCli(sb, ["offline", "replay", "--json"]);
      expect(replayOnline.exitCode).toBe(0);
      expect(
        replayOnline.json<{
          replayed: number;
          failed: number;
          remaining: number;
          skippedOffline: boolean;
        }>(),
      ).toMatchObject({
        replayed: 0,
        failed: 0,
        remaining: 0,
        skippedOffline: false,
      });
      assertNoSecretsInOutput(replayOnline.stdout);
    } finally {
      await daemon.stop();
    }
  });

  it("T1-07 [F7.2] astra CLI falls back transparently to standalone AstraDaemon when no socket exists and prints systemd service units", async () => {
    const sb = await makeSandbox("r7-t1-07");

    const health = await spawnAstraCli(sb, ["health", "--json"]);
    expect(health.exitCode).toBe(0);
    expect(health.json<{ via: string; ok: boolean }>()).toMatchObject({
      via: "standalone",
      ok: true,
    });

    const daemonStatus = await spawnAstraCli(sb, ["daemon", "status", "--json"]);
    expect(daemonStatus.exitCode).toBe(1);
    expect(daemonStatus.json<{ running: boolean }>()).toEqual({ running: false });

    const unitPrint = await spawnAstraCli(sb, [
      "daemon",
      "unit",
      "print",
      "--platform",
      "linux",
      "--json",
    ]);
    expect(unitPrint.exitCode).toBe(0);
    const unit = unitPrint.json<{ unitName: string; targetPath: string; content: string }>();
    expect(unit.unitName).toBe("astranavi-daemon.service");
    expect(unit.content).toContain("--foreground");
    assertNoSecretsInOutput(unit.content);
  });

  it("T1-08 [F7.2] NlmsEchoCanceller attenuates correlated speaker playback echo (>12 dB ERLE) while preserving residual signal", async () => {
    await makeSandbox("r7-t1-08");
    const aecMod = await probeTargetModule<VoiceAecModuleLike>(
      "src/core/voice/aec.ts",
      "VoiceAec",
      ["NlmsEchoCanceller", "computeErleDb", "computeRms"],
    );

    const aec = new aecMod.NlmsEchoCanceller({ filterLength: 64, stepSize: 0.45 });
    const sampleCount = 1600;
    const ref = new Float32Array(sampleCount);
    const mic = new Float32Array(sampleCount);

    for (let i = 0; i < sampleCount; i += 1) {
      const s =
        0.35 * Math.sin((2 * Math.PI * 310 * i) / 16_000) +
        0.2 * Math.sin((2 * Math.PI * 740 * i) / 16_000);
      ref[i] = s;
      // Linear multipath room echo (delays of 3 and 7 samples)
      const d3 = i >= 3 ? (ref[i - 3] ?? 0) : 0;
      const d7 = i >= 7 ? (ref[i - 7] ?? 0) : 0;
      mic[i] = 0.65 * d3 + 0.25 * d7;
    }

    const residual = aec.process(mic, ref);
    const micTail = mic.subarray(800);
    const resTail = residual.subarray(800);
    const erle = aecMod.computeErleDb(micTail, resTail);

    expect(erle).toBeGreaterThan(12);
    expect(aecMod.computeRms(resTail)).toBeLessThan(aecMod.computeRms(micTail) * 0.25);
  });

  it("T1-09 [F7.2] BargeInController interrupts within <=150ms sustained speech (4x32ms=128ms) and reports heardText + spokenWordOffset", async () => {
    await makeSandbox("r7-t1-09");
    const aecMod = await probeTargetModule<VoiceAecModuleLike>(
      "src/core/voice/aec.ts",
      "VoiceAec",
      ["BargeInController", "BARGE_IN_FRAME_MS", "BARGE_IN_TRIGGER_MS"],
    );

    expect(aecMod.BARGE_IN_FRAME_MS).toBe(32);
    expect(aecMod.BARGE_IN_TRIGGER_MS).toBe(120);

    const observedEvents: BargeInEventLike[] = [];
    const controller = new aecMod.BargeInController({
      onBargeIn: (ev) => observedEvents.push(ev),
    });

    const fullText = "One two three four five six seven eight.";
    controller.beginSpeaking(fullText, 2000, 10_000);
    expect(controller.speaking).toBe(true);

    // 3 frames = 96ms (< 120ms threshold): should not interrupt yet
    for (let i = 0; i < 3; i += 1) {
      expect(
        controller.processFrame({
          speechProbability: 0.9,
          residualRms: 0.08,
          nowMs: 10_900 + i * 32,
        }),
      ).toBeNull();
    }
    expect(controller.speaking).toBe(true);

    // 4th frame = 128ms (<= 150ms target): triggers barge-in
    const ev = controller.processFrame({
      speechProbability: 0.92,
      residualRms: 0.09,
      nowMs: 11_000,
    });
    expect(ev).not.toBeNull();
    expect(controller.speaking).toBe(false);
    expect(ev?.fullText).toBe(fullText);
    expect(ev?.elapsedMs).toBe(1000);
    expect((ev?.heardText ?? "").length).toBeGreaterThan(0);
    expect(ev?.spokenWordOffset).toBeGreaterThanOrEqual(3);
    expect(observedEvents).toHaveLength(1);
    expect(observedEvents[0]).toEqual(ev);
  });

  it("T1-10 [F7.2] Speaker.interrupt() halts active utterance mid-stream, drops queued sentences, and emits heardText offset report", async () => {
    const sb = await makeSandbox("r7-t1-10");
    const speakerMod = await probeTargetModule<SpeakerModuleLike>(
      "src/core/voice/speaker.ts",
      "Speaker",
      ["Speaker"],
    );

    let synthCount = 0;
    let releaseSecondSynth: (() => void) | null = null;
    let resolveFirstAudio!: () => void;
    const firstAudioDone = new Promise<void>((res) => {
      resolveFirstAudio = res;
    });

    const backend: VoiceBackendLike = {
      label: "e2e-pcm-voice",
      supports: (lang) => lang === "en",
      warm: async () => undefined,
      synthesize: async () => {
        synthCount += 1;
        if (synthCount === 1) {
          return { samples: new Float32Array(16_000), sampleRate: 16_000 };
        }
        await new Promise<void>((res) => {
          releaseSecondSynth = res;
        });
        return { samples: new Float32Array(8_000), sampleRate: 16_000 };
      },
      rest: async () => undefined,
      dispose: async () => undefined,
    };

    const audioCalls: string[] = [];
    const bargeIns: SpeakerReportLike[] = [];
    const errors: string[] = [];

    const speaker = new speakerMod.Speaker({
      backend,
      language: "en",
      onAudio: (_samples, _sr, meta) => {
        audioCalls.push(meta?.text ?? "");
        if (audioCalls.length === 1) resolveFirstAudio();
      },
      onBargeIn: (ev) => bargeIns.push(ev),
      onError: (msg) => errors.push(msg),
    });

    speaker.push("First sentence here. Second sentence queued.");
    speaker.end();
    await firstAudioDone;

    const report = speaker.interrupt(Date.now() + 500);
    expect(report).not.toBeNull();
    expect(report?.fullText).toBe("First sentence here.");
    expect(report?.fullText.startsWith(report?.heardText ?? "")).toBe(true);
    expect(report?.spokenWordOffset).toBeGreaterThanOrEqual(1);
    expect(bargeIns).toHaveLength(1);

    // Release in-flight synthesis for sentence 2; generation bump must discard it
    if (releaseSecondSynth) {
      (releaseSecondSynth as () => void)();
    }
    await new Promise((res) => setTimeout(res, 20));
    expect(audioCalls).toEqual(["First sentence here."]);
    expect(speaker.quiet).toBe(true);
    expect(errors).toEqual([]);

    const daemon = await startDaemonClient(sb, { mode: "in-process" });
    try {
      const interruptRes = await daemon.rpc<{ ok: boolean }>("chat.interrupt");
      expect(interruptRes).toEqual({ ok: true });
    } finally {
      await daemon.stop();
    }
  });

  // ---------------------------------------------------------------------------
  // F7.3: Focus-Aware Digest Batching
  // ---------------------------------------------------------------------------

  it("T1-11 [F7.3] AttentionArbiter classifies deep_focus, gaming, away_from_desk, conversational, and idle_at_desk", async () => {
    await makeSandbox("r7-t1-11");
    const mod = await probeContractTarget<AttentionModuleLike>(CONTRACT_TARGETS.attention);

    expect(
      mod.deriveAttentionState({
        gameActive: true,
        voiceActive: true,
        screenLocked: false,
        idleSeconds: 0,
        phoneOnLan: false,
      }),
    ).toBe("gaming");

    expect(
      mod.deriveAttentionState({
        gameActive: false,
        voiceActive: false,
        screenLocked: false,
        idleSeconds: 300,
        phoneOnLan: true,
      }),
    ).toBe("away_from_desk");

    expect(
      mod.deriveAttentionState({
        gameActive: false,
        voiceActive: true,
        screenLocked: false,
        idleSeconds: 5,
        phoneOnLan: false,
      }),
    ).toBe("conversational");

    expect(
      mod.deriveAttentionState({
        gameActive: false,
        voiceActive: false,
        screenLocked: false,
        idleSeconds: 10,
        phoneOnLan: false,
        activeApp: "code",
        focusMinutes: 12,
      }),
    ).toBe("deep_focus");

    expect(
      mod.deriveAttentionState({
        gameActive: false,
        voiceActive: false,
        screenLocked: false,
        idleSeconds: 2,
        phoneOnLan: false,
        activeApp: "firefox",
        focusMinutes: 1,
      }),
    ).toBe("idle_at_desk");
  });

  it("T1-12 [F7.3] AttentionArbiter batches timely and digestible updates into a digest during deep_focus with wakeGpu=false and flushes cleanly", async () => {
    await makeSandbox("r7-t1-12");
    const mod = await probeContractTarget<AttentionModuleLike>(CONTRACT_TARGETS.attention);
    const arbiter = new mod.AttentionArbiter({
      now: () => new Date("2026-12-01T15:00:00Z"),
    });

    const focusSignals: AttentionSignalsLike = {
      gameActive: false,
      voiceActive: false,
      screenLocked: false,
      idleSeconds: 0,
      phoneOnLan: true,
      activeApp: "nvim",
      focusMinutes: 25,
    };

    const d1 = arbiter.route(
      { id: "n1", kind: "email", urgency: "timely", text: "PR review requested" },
      focusSignals,
    );
    const d2 = arbiter.route(
      { id: "n2", kind: "calendar", urgency: "digestible", text: "Standup notes posted" },
      focusSignals,
    );
    const dCrit = arbiter.route(
      { id: "n3", kind: "security", urgency: "critical", text: "Disk 99% full" },
      focusSignals,
    );

    expect(d1).toMatchObject({ state: "deep_focus", action: "queue_digest", wakeGpu: false });
    expect(d2).toMatchObject({ state: "deep_focus", action: "queue_digest", wakeGpu: false });
    expect(dCrit).toMatchObject({
      state: "deep_focus",
      action: "overlay_non_intrusive",
      wakeGpu: false,
      notifyMobile: true,
    });
    expect(arbiter.queuedCount).toBe(2);

    const flushed = arbiter.flushDigest("While you focused:");
    expect(flushed.count).toBe(2);
    expect(flushed.summary).toContain("While you focused:");
    expect(flushed.summary).toContain("PR review requested");
    expect(flushed.summary).toContain("Standup notes posted");
    expect(arbiter.queuedCount).toBe(0);
  });

  it("T1-13 [F7.3] Initiative holds unrequested alerts during DND and releases them as one consolidated summary when quiet period ends", async () => {
    await makeSandbox("r7-t1-13");
    const mod = await probeTargetModule<InitiativeModuleLike>(
      "src/core/initiative.ts",
      "Initiative",
      ["Initiative"],
    );

    let dnd = true;
    const deliveries: { text: string; outsideText: boolean; plain: string }[] = [];
    const initiative = new mod.Initiative({
      deliver: (text, opts) => deliveries.push({ text, ...opts }),
      whenFree: async () => undefined,
      doNotDisturb: () => dnd,
    });

    expect(
      initiative.raise({
        kind: "alert",
        text: "Build finished with 2 warnings.",
        requested: false,
        key: "build-warn",
      }),
    ).toBe(true);
    expect(
      initiative.raise({
        kind: "briefing",
        text: "Afternoon calendar clear.",
        requested: false,
        key: "cal-clear",
      }),
    ).toBe(true);

    expect(initiative.holding).toBe(true);
    expect(initiative.heldCount).toBe(2);
    expect(deliveries).toHaveLength(0);

    dnd = false;
    initiative.release();
    await new Promise((res) => setTimeout(res, 25));

    expect(initiative.heldCount).toBe(0);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.text).toContain("Build finished with 2 warnings.");
    expect(deliveries[0]?.text).toContain("Afternoon calendar clear.");
  });

  it("T1-14 [F7.3] AttentionArbiter detects active video/voice meetings and fullscreen editors and batches low-urgency interruptions under interruption budget", async () => {
    await makeSandbox("r7-t1-14");
    const attentionMod = await probeContractTarget<AttentionModuleLike>(CONTRACT_TARGETS.attention);
    await probeTargetModule<InitiativeModuleLike>("src/core/initiative.ts", "Initiative", [
      "Initiative",
    ]);

    const arbiter = new attentionMod.AttentionArbiter();
    const meetingSignals: AttentionSignalsLike = {
      gameActive: false,
      voiceActive: false,
      screenLocked: false,
      idleSeconds: 0,
      phoneOnLan: false,
      activeApp: "zoom",
      inMeeting: true,
    };
    const fullscreenEditorSignals: AttentionSignalsLike = {
      gameActive: false,
      voiceActive: false,
      screenLocked: false,
      idleSeconds: 0,
      phoneOnLan: false,
      activeApp: "alacritty",
      fullscreenEditor: true,
    };

    const meetingState = attentionMod.deriveAttentionState(meetingSignals);
    const meetingRoute = arbiter.route(
      { id: "m1", kind: "reminder", urgency: "timely", text: "New email arrived" },
      meetingSignals,
    );
    const fsState = attentionMod.deriveAttentionState(fullscreenEditorSignals);
    const fsRoute = arbiter.route(
      { id: "m2", kind: "reminder", urgency: "timely", text: "Package update ready" },
      fullscreenEditorSignals,
    );

    if (
      meetingState === "idle_at_desk" ||
      meetingRoute.action !== "queue_digest" ||
      fsState === "idle_at_desk" ||
      fsRoute.action !== "queue_digest"
    ) {
      throw new ContractMismatchError(
        "AttentionArbiter",
        "src/core/attention.ts",
        "M5 meeting/fullscreen-editor detection and Initiative interruption-budget digest batching are not implemented yet.",
      );
    }

    expect(meetingRoute.wakeGpu).toBe(false);
    expect(fsRoute.wakeGpu).toBe(false);
  });

  it("T1-15 [F7.3] AttentionArbiter routes away_from_desk timely/critical notifications to mobile without waking local GPU", async () => {
    await makeSandbox("r7-t1-15");
    const mod = await probeContractTarget<AttentionModuleLike>(CONTRACT_TARGETS.attention);
    const arbiter = new mod.AttentionArbiter();
    const awaySignals: AttentionSignalsLike = {
      gameActive: false,
      voiceActive: false,
      screenLocked: true,
      idleSeconds: 600,
      phoneOnLan: true,
    };

    const timely = arbiter.route(
      { id: "a1", kind: "alert", urgency: "timely", text: "Compile finished" },
      awaySignals,
    );
    const critical = arbiter.route(
      { id: "a2", kind: "security", urgency: "critical", text: "Auth prompt waiting" },
      awaySignals,
    );
    const digestible = arbiter.route(
      { id: "a3", kind: "summary", urgency: "digestible", text: "Daily digest ready" },
      awaySignals,
    );

    expect(timely).toMatchObject({
      state: "away_from_desk",
      action: "route_mobile",
      notifyMobile: true,
      wakeGpu: false,
    });
    expect(critical).toMatchObject({
      state: "away_from_desk",
      action: "route_mobile",
      notifyMobile: true,
      wakeGpu: false,
    });
    expect(digestible).toMatchObject({
      state: "away_from_desk",
      action: "queue_digest",
      notifyMobile: false,
      wakeGpu: false,
    });
  });

  // ---------------------------------------------------------------------------
  // F7.4: "Show Me How" & Screen-Reader Accessibility
  // ---------------------------------------------------------------------------

  it("T1-16 [F7.4] GuidedCoach generates non-destructive 'Show Me How' step-highlight payloads without executing target actions", async () => {
    await makeSandbox("r7-t1-16");
    const mod = await probeContractTarget<GuidedCoachModuleLike>(CONTRACT_TARGETS.guidedCoach);
    const coach = instantiateGuidedCoach(mod);

    if (typeof coach.start !== "function") {
      throw new ContractMismatchError(
        "GuidedCoach",
        CONTRACT_TARGETS.guidedCoach.relPath,
        "Expected GuidedCoach.start() method.",
      );
    }

    const session = await coach.start("Export table to CSV");
    const step = session.currentStep ?? session.steps?.[0];
    expect(step).toBeDefined();
    expect((step?.instruction ?? step?.title ?? "").length).toBeGreaterThan(0);
    expect(step?.executedMutatingAction).toBe(false);
    const hasHighlight = Boolean(
      step?.highlight?.bounds || step?.highlight?.selector || step?.bounds || step?.selector,
    );
    expect(hasHighlight).toBe(true);
  });

  it("T1-17 [F7.4] AstraDaemon exposes coach.start, coach.nextStep, and coach.stop RPC lifecycle for 'Show Me How' sessions", async () => {
    const sb = await makeSandbox("r7-t1-17");
    await probeContractTarget<GuidedCoachModuleLike>(CONTRACT_TARGETS.guidedCoach);

    // coach.start reads what is under the pointer: a stand-in, not this desktop.
    const daemon = await startDaemonClient(sb, {
      mode: "in-process",
      afterStart: (started) => pointerOffDesktop(started as AstraDaemon),
    });
    try {
      let started: GuidedCoachSessionLike & Record<string, unknown>;
      try {
        started = await daemon.rpc<GuidedCoachSessionLike & Record<string, unknown>>(
          "coach.start",
          {
            task: "Check firewall status",
          },
        );
      } catch (err) {
        throw new ContractMismatchError(
          "AstraDaemon",
          "src/daemon/runtime.ts",
          `coach.start RPC missing or incompatible: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      expect(typeof started.sessionId).toBe("string");
      expect((started.sessionId ?? "").trim().length).toBeGreaterThan(0);
      if (started.active !== undefined) {
        expect(started.active).toBe(true);
      }
      const firstStep = started.currentStep ?? started.steps?.[0];
      expect(firstStep).toBeDefined();
      const firstIdx = firstStep?.stepIndex ?? firstStep?.index;
      expect(typeof firstIdx).toBe("number");
      expect(firstIdx).toBeGreaterThanOrEqual(0);
      expect((firstStep?.instruction ?? firstStep?.title ?? "").trim().length).toBeGreaterThan(0);
      expect(firstStep?.executedMutatingAction).toBe(false);
      expect(
        Boolean(
          firstStep?.highlight?.bounds ||
          firstStep?.highlight?.selector ||
          firstStep?.bounds ||
          firstStep?.selector,
        ),
      ).toBe(true);

      const nextRaw = await daemon.rpc<Record<string, unknown>>("coach.nextStep", {
        sessionId: started.sessionId,
      });
      const nextStep = (nextRaw["currentStep"] ??
        nextRaw["step"] ??
        nextRaw) as GuidedCoachStepLike | null;
      expect(nextStep).not.toBeNull();
      const nextIdx = nextStep?.stepIndex ?? nextStep?.index;
      expect(typeof nextIdx).toBe("number");
      expect(nextIdx).toBeGreaterThan(firstIdx as number);
      expect((nextStep?.instruction ?? nextStep?.title ?? "").trim().length).toBeGreaterThan(0);
      expect(nextStep?.executedMutatingAction).toBe(false);
      expect(
        Boolean(
          nextStep?.highlight?.bounds ||
          nextStep?.highlight?.selector ||
          nextStep?.bounds ||
          nextStep?.selector,
        ),
      ).toBe(true);

      const stopped = await daemon.rpc<Record<string, unknown>>("coach.stop", {
        sessionId: started.sessionId,
      });
      expect(stopped["active"]).toBe(false);
      if (stopped["sessionId"] !== undefined) {
        expect(stopped["sessionId"]).toBe(started.sessionId);
      }
    } finally {
      await daemon.stop();
    }
  });

  it("T1-18 [F7.4] Renderer HTML ships screen-reader ARIA live regions (#reply-aloud, #permission-ask, #status-pill) and accessible control labels", async () => {
    await makeSandbox("r7-t1-18");
    const htmlPath = assertFileExists("src/renderer/index.html", "RendererHtml");
    const html = await readFile(htmlPath, "utf8");

    expect(html).toMatch(/id="reply-aloud"[^>]*class="visually-hidden"[^>]*aria-live="polite"/);
    expect(html).toMatch(/id="reply"[^>]*aria-live="off"/);
    expect(html).toMatch(/id="permission-ask"[^>]*class="visually-hidden"[^>]*role="alert"/);
    expect(html).toMatch(/id="caution"[^>]*role="alert"/);
    expect(html).toMatch(/id="status-pill"[^>]*role="status"[^>]*aria-live="polite"/);
    expect(html).toMatch(
      /id="permission"[\s\S]*?role="group"[\s\S]*?aria-labelledby="permission-title"/,
    );
    expect(html).toMatch(/id="mini-toolbar"[^>]*role="toolbar"[^>]*aria-label="Quick controls"/);
    expect(html).toMatch(/id="ask-input"[\s\S]*?aria-label="Message"/);
  });

  it("T1-19 [F7.4] Voice-control prosody and speech-text pipeline strips markup cues cleanly and extracts wake-word commands", async () => {
    await makeSandbox("r7-t1-19");
    const speechMod = await probeTargetModule<SpeechTextModuleLike>(
      "src/core/voice/speechText.ts",
      "SpeechText",
      ["cleanForSpeech", "parseProsodyScript"],
    );
    const wakeMod = await probeTargetModule<WakeNameModuleLike>(
      "src/core/wakeName.ts",
      "WakeName",
      ["afterWakeName"],
    );

    const cleaned = speechMod.cleanForSpeech("[emphasis] Step one complete! [pause 250ms]");
    expect(cleaned).toBe("Step one complete!");

    const prosody = speechMod.parseProsodyScript("[emphasis] Click Export [pause 300ms]");
    expect(prosody.speakText).toBe("Click Export");
    expect(prosody.pausesMs).toEqual([300]);
    expect(prosody.gestureHints).toContain("nod");

    const command = wakeMod.afterWakeName("Hey Astra, show me how to export this", []);
    expect(command).toBe("show me how to export this");
    expect(wakeMod.afterWakeName("Astra Navi: next step", [])).toBe("next step");
    expect(wakeMod.afterWakeName("Hey Lyra, stop coaching", [], "Lyra")).toBe("stop coaching");
    expect(wakeMod.afterWakeName("The news anchor mentioned exporting tables", [])).toBeNull();
  });

  it("T1-20 [F7.4] GuidedCoach emits screen-reader-quality ARIA narration summaries and keyboard/voice step navigation hints for every coaching step", async () => {
    await makeSandbox("r7-t1-20");
    const mod = await probeContractTarget<GuidedCoachModuleLike>(CONTRACT_TARGETS.guidedCoach);
    const coach = instantiateGuidedCoach(mod);

    if (typeof coach.start !== "function" || typeof coach.nextStep !== "function") {
      throw new ContractMismatchError(
        "GuidedCoach",
        CONTRACT_TARGETS.guidedCoach.relPath,
        "Expected GuidedCoach.start() and nextStep() methods.",
      );
    }

    const session = await coach.start("Open system settings");
    const step1 = session.currentStep ?? session.steps?.[0];
    const narration1 = step1?.ariaAnnouncement ?? step1?.spokenDescription ?? "";
    expect(narration1.length).toBeGreaterThan(5);
    expect(narration1).not.toMatch(/<[a-z]+[^>]*>/i);
    expect(Array.isArray(step1?.voiceHints) && step1.voiceHints.length > 0).toBe(true);
    expect((step1?.voiceHints ?? []).join(" ")).toMatch(/next|repeat|stop|skip/i);

    const step2 = await coach.nextStep(session.sessionId);
    if (step2) {
      const narration2 = step2.ariaAnnouncement ?? step2.spokenDescription ?? "";
      expect(narration2.length).toBeGreaterThan(5);
      expect(Array.isArray(step2.voiceHints) && step2.voiceHints.length > 0).toBe(true);
      expect((step2.voiceHints ?? []).join(" ")).toMatch(/next|repeat|stop|skip/i);
    }

    if (typeof (coach as { handleVoiceCommand?: unknown }).handleVoiceCommand === "function") {
      const handleVoice = (
        coach as {
          handleVoiceCommand: (cmd: string, sessionId?: string) => Promise<unknown> | unknown;
        }
      ).handleVoiceCommand.bind(coach);
      const voiceNext = await handleVoice("next", session.sessionId);
      expect(voiceNext).toBeDefined();
      const voiceStop = await handleVoice("stop", session.sessionId);
      expect(voiceStop).toBeDefined();
    }

    await coach.stop?.(session.sessionId);
  });
});
