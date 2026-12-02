import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  ContractMismatchError,
  assertFileExists,
  assertNoSecretsInOutput,
  createE2eSandbox,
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
  stale?: boolean;
  degraded?: boolean;
}

interface SpatialContextBinderLike {
  bind?(
    input: Record<string, unknown>,
  ): Promise<SpatialContextLike | null> | SpatialContextLike | null;
  capture?(
    input?: Record<string, unknown>,
  ): Promise<SpatialContextLike | null> | SpatialContextLike | null;
  bindAt?(
    x: number,
    y: number,
    input?: Record<string, unknown>,
  ): Promise<SpatialContextLike | null> | SpatialContextLike | null;
}

interface SpatialBindingModuleLike extends Record<string, unknown> {
  SpatialContextBinder?: new (options?: Record<string, unknown>) => SpatialContextBinderLike;
}

interface GuidedCoachStepLike {
  index?: number;
  stepIndex?: number;
  instruction?: string;
  title?: string;
  status?: string;
  reanchorRequired?: boolean;
  highlight?: {
    bounds?: { x: number; y: number; width: number; height: number };
    selector?: string;
    label?: string;
  } | null;
  ariaAnnouncement?: string;
  spokenDescription?: string;
}

interface GuidedCoachSessionLike {
  sessionId?: string;
  active?: boolean;
  completed?: boolean;
  stepIndex?: number;
  totalSteps?: number;
  currentStep?: GuidedCoachStepLike | null;
  steps?: readonly GuidedCoachStepLike[];
}

interface GuidedCoachLike {
  start?(
    task: string,
    options?: Record<string, unknown>,
  ): Promise<GuidedCoachSessionLike> | GuidedCoachSessionLike;
  nextStep?(sessionId?: string): Promise<GuidedCoachStepLike | null> | GuidedCoachStepLike | null;
  prevStep?(sessionId?: string): Promise<GuidedCoachStepLike | null> | GuidedCoachStepLike | null;
  stop?(sessionId?: string): Promise<unknown> | unknown;
  getSession?(sessionId: string): GuidedCoachSessionLike | null | undefined;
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
  parseXpropRootIds: (raw: string) => {
    desktopWidth: number;
    desktopHeight: number;
    activeWindowId: string | null;
    clientIds: string[];
  };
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
  processFrame(frame: {
    speechProbability: number;
    residualRms: number;
    nowMs?: number;
  }): BargeInEventLike | null;
}

interface VoiceAecModuleLike extends Record<string, unknown> {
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
  evaluateWakeRoomGate: (input: {
    text: string;
    otherNames?: readonly string[];
    signalRms: number;
    noiseFloorRms: number;
    speakerCosine?: number;
    minSnrDb?: number;
    minSpeakerCosine?: number;
  }) => { accepted: boolean; remainder: string | null; snrDb: number; reason?: string };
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
  say(text: string): void;
  interrupt(nowMs?: number): SpeakerReportLike | null;
}

interface SpeakerModuleLike extends Record<string, unknown> {
  Speaker: new (options: {
    backend: VoiceBackendLike;
    language: string;
    onAudio: (samples: Float32Array, sampleRate: number) => void;
    onBargeIn?: (event: SpeakerReportLike) => void;
    onError: (message: string) => void;
  }) => SpeakerLike;
}

interface AttentionSignalsLike {
  gameActive: boolean;
  voiceActive: boolean;
  screenLocked: boolean;
  idleSeconds: number;
  phoneOnLan: boolean;
  activeApp?: string;
  focusMinutes?: number;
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
  queuedDigest(): readonly { id: string; text: string }[];
  route(
    item: { id: string; kind: string; urgency: "critical" | "timely" | "digestible"; text: string },
    signals: AttentionSignalsLike,
  ): AttentionDecisionLike;
  flushDigest(lead?: string): { count: number; summary: string; items: readonly unknown[] };
}

interface AttentionModuleLike extends Record<string, unknown> {
  AttentionArbiter: new (options?: Record<string, unknown>) => AttentionArbiterLike;
}

interface InitiativeLike {
  readonly heldCount: number;
  raise(event: {
    kind: "reminder" | "mission" | "alert" | "briefing" | "routine" | "order" | "agenda";
    text: string;
    requested: boolean;
    outsideText?: boolean;
    key?: string;
    plain?: string;
    confidence?: number;
    contextBucket?: string;
  }): boolean;
  release(lead?: string | null): void;
}

interface InitiativeModuleLike extends Record<string, unknown> {
  Initiative: new (deps: {
    deliver: (text: string, options: { outsideText: boolean; plain: string }) => void;
    whenFree: () => Promise<void>;
    doNotDisturb: () => boolean;
    calibratedThresholds?: (contextBucket: string) => { tauSpeak: number };
    now?: () => number;
  }) => InitiativeLike;
}

interface SpeechTextModuleLike extends Record<string, unknown> {
  cleanForSpeech: (text: string) => string;
  parseProsodyScript: (
    text: string,
    options?: { lateNight?: boolean },
  ) => {
    speakText: string;
    gainScale: number;
    pausesMs: number[];
    gestureHints: string[];
  };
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
): Promise<SpatialContextLike | null> {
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

describe("R7 Interaction & Accessibility — Tier 2 Boundary & Negative Cases", () => {
  // ---------------------------------------------------------------------------
  // F7.1: Point-and-Talk Spatial Binding Boundaries
  // ---------------------------------------------------------------------------

  it("T2-01 [F7.1] SpatialContextBinder handles off-screen, negative-coordinate, and multi-monitor boundary pointer positions without throwing", async () => {
    await makeSandbox("r7-t2-01");
    const mod = await probeContractTarget<SpatialBindingModuleLike>(
      CONTRACT_TARGETS.spatialBinding,
    );
    const binder = instantiateSpatialBinder(mod, {
      getWindowAt: async () => null,
      getElementAtPoint: async () => null,
    });

    for (const [x, y] of [
      [-500, -200],
      [0, 0],
      [10_000, 10_000],
    ] as const) {
      const ctx = await captureSpatial(binder, x, y);
      expect(ctx).not.toBeNull();
      expect(ctx?.coordinates).toEqual({ x, y });
      expect(Number.isFinite(ctx?.coordinates?.x)).toBe(true);
      expect(Number.isFinite(ctx?.coordinates?.y)).toBe(true);
      expect(ctx?.window).toBeNull();
      expect(ctx?.element).toBeNull();
    }

    const multiMonitorBinder = instantiateSpatialBinder(mod, {
      getCursorPosition: async () => ({ x: -400, y: 100 }),
      getWindowAt: async () => ({ id: "win-m2", app: "kate", title: "Left Monitor" }),
      getElementAtPoint: async (px: number, py: number) => ({
        role: "push_button",
        name: "LeftMonitorBtn",
        bounds: { x: px - 20, y: py - 10, width: 110, height: 32 },
      }),
    });
    const m2Ctx = await captureSpatial(multiMonitorBinder, -400, 100);
    expect(m2Ctx).not.toBeNull();
    expect(m2Ctx?.coordinates).toEqual({ x: -400, y: 100 });
    expect(m2Ctx?.element?.bounds).toBeDefined();
    expect(Number.isFinite(m2Ctx?.element?.bounds?.x)).toBe(true);
    expect(Number.isFinite(m2Ctx?.element?.bounds?.y)).toBe(true);
    expect(m2Ctx?.element?.bounds?.width).toBeGreaterThanOrEqual(0);
    expect(m2Ctx?.element?.bounds?.height).toBeGreaterThanOrEqual(0);

    let nanCtx: SpatialContextLike | null = null;
    let nanThrew = false;
    try {
      nanCtx = await captureSpatial(binder, Number.NaN, 100);
    } catch {
      nanThrew = true;
    }
    expect(nanThrew || nanCtx === null).toBe(true);
  });

  it("T2-02 [F7.1] SpatialContextBinder redacts/omits sensitive password fields and excluded apps from bound context", async () => {
    await makeSandbox("r7-t2-02");
    const mod = await probeContractTarget<SpatialBindingModuleLike>(
      CONTRACT_TARGETS.spatialBinding,
    );
    const binder = instantiateSpatialBinder(mod, {
      getCursorPosition: async () => ({ x: 400, y: 300 }),
      getWindowAt: async () => ({ id: "w-kp", app: "KeePassXC", title: "Vault.kdbx" }),
      getElementAtPoint: async () => ({
        role: "password_text",
        name: "Master Password",
        value: "super-secret-pass-99",
        bounds: { x: 350, y: 280, width: 200, height: 30 },
      }),
    });

    const ctx = await captureSpatial(binder, 400, 300);
    expect(ctx).not.toBeNull();
    expect(
      ctx?.coordinates ??
        (ctx?.x !== undefined && ctx?.y !== undefined ? { x: ctx.x, y: ctx.y } : undefined),
    ).toEqual({ x: 400, y: 300 });
    expect(ctx?.window?.app).toBe("KeePassXC");
    expect(ctx?.window?.title).toBe("Vault.kdbx");
    const kpElementOmittedOrRedacted =
      ctx?.element === null ||
      (ctx?.element !== undefined &&
        ctx.element.value === undefined &&
        ctx.element.preview === undefined);
    expect(kpElementOmittedOrRedacted).toBe(true);
    assertNoSecretsInOutput(JSON.stringify(ctx), ["super-secret-pass-99"]);

    const pwBinder = instantiateSpatialBinder(mod, {
      getCursorPosition: async () => ({ x: 500, y: 400 }),
      getWindowAt: async () => ({ id: "w-web", app: "firefox", title: "Account Login" }),
      getElementAtPoint: async () => ({
        role: "password_text",
        name: "Account Password",
        value: "non-excluded-secret-42",
        preview: "non-excluded-secret-42",
        bounds: { x: 450, y: 380, width: 200, height: 30 },
      }),
    });

    const pwCtx = await captureSpatial(pwBinder, 500, 400);
    expect(pwCtx).not.toBeNull();
    expect(
      pwCtx?.coordinates ??
        (pwCtx?.x !== undefined && pwCtx?.y !== undefined ? { x: pwCtx.x, y: pwCtx.y } : undefined),
    ).toEqual({ x: 500, y: 400 });
    expect(pwCtx?.window?.app).toBe("firefox");
    expect(pwCtx?.element).not.toBeNull();
    expect(pwCtx?.element?.role).toBe("password_text");
    expect(pwCtx?.element?.value === undefined || pwCtx.element.value === "[hidden]").toBe(true);
    expect(pwCtx?.element?.preview === undefined || pwCtx.element.preview === "[hidden]").toBe(
      true,
    );
    assertNoSecretsInOutput(JSON.stringify(pwCtx), ["non-excluded-secret-42"]);
  });

  it("T2-03 [F7.1] SpatialContextBinder enforces stale-pointer TTL expiry so old hover coordinates do not attach to later utterances", async () => {
    await makeSandbox("r7-t2-03");
    const mod = await probeContractTarget<SpatialBindingModuleLike>(
      CONTRACT_TARGETS.spatialBinding,
    );
    let nowMs = 1_000_000;
    const binder = instantiateSpatialBinder(mod, {
      now: () => nowMs,
      maxAgeMs: 5_000,
      getCursorPosition: async () => ({ x: 150, y: 150 }),
      getWindowAt: async () => ({ id: "w1", app: "firefox", title: "Docs" }),
      getElementAtPoint: async () => ({
        role: "heading",
        name: "Summary",
        bounds: { x: 100, y: 100, width: 200, height: 32 },
      }),
    });

    const fresh = await captureSpatial(binder, 150, 150);
    expect(fresh).not.toBeNull();
    nowMs += 15_000;
    const stale = await captureSpatial(binder, 150, 150, { capturedAtMs: 1_000_000 });
    expect(stale === null || stale.stale === true).toBe(true);
  });

  it("T2-04 [F7.1] windowAt ignores minimized/hidden windows and breaks Z-order ties deterministically in favor of highest stacking order", async () => {
    const sb = await makeSandbox("r7-t2-04");
    const desktopMod = await probeTargetModule<DesktopModuleLike>(
      "src/core/desktop.ts",
      "Desktop",
      ["windowAt", "parseXpropRootIds"],
    );

    const rootRaw = [
      "_NET_DESKTOP_GEOMETRY(CARDINAL) = 1920, 1080",
      "_NET_ACTIVE_WINDOW(WINDOW): window id # 0x200",
      "_NET_CLIENT_LIST(WINDOW): window id # 0x300, 0x200, 0x100",
      "_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x100, 0x200, 0x300",
    ].join("\n");

    const parsedRoot = desktopMod.parseXpropRootIds(rootRaw);
    expect(parsedRoot.clientIds).toEqual(["0x100", "0x200", "0x300"]);
    expect(parsedRoot.activeWindowId).toBe("0x200");

    const x11Env: NodeJS.ProcessEnv = { XDG_SESSION_TYPE: "x11", DISPLAY: ":99" };
    const geomMap = JSON.stringify({
      "0x100": { x: 0, y: 0, width: 900, height: 700 },
      "0x200": { x: 100, y: 100, width: 500, height: 500 },
      "0x300": { x: 50, y: 50, width: 600, height: 600 },
    });

    const runner: DesktopRunnerFn = async (program, args) => {
      if (program === "xprop" && args[0] === "-root") return rootRaw;
      if (program === "python3" && args[0] === "-I") return geomMap;
      if (program === "xprop" && args[0] === "-id") {
        const xid = args[1];
        if (xid === "0x100") {
          return '_NET_WM_NAME(UTF8_STRING) = "Shell"\nWM_CLASS(STRING) = "alacritty", "Alacritty"\n_NET_WM_PID(CARDINAL) = 101';
        }
        if (xid === "0x200") {
          return '_NET_WM_NAME(UTF8_STRING) = "Docs"\nWM_CLASS(STRING) = "firefox", "Firefox"\n_NET_WM_PID(CARDINAL) = 202';
        }
        if (xid === "0x300") {
          return '_NET_WM_NAME(UTF8_STRING) = "Hidden"\nWM_CLASS(STRING) = "code", "Code"\n_NET_WM_PID(CARDINAL) = 303\n_NET_WM_STATE(ATOM) = _NET_WM_STATE_HIDDEN';
        }
      }
      throw new Error(`Unexpected runner call: ${program} ${args.join(" ")}`);
    };

    const hit = await sb.scopedProcessEnv(() =>
      desktopMod.windowAt(sb.tmpDir, 300, 300, { env: x11Env, runner }),
    );
    expect(hit).toEqual({
      id: "0x200",
      app: "Firefox",
      title: "Docs",
    });
  });

  it("T2-05 [F7.1] SpatialContextBinder degrades cleanly when AT-SPI is unavailable, falling back to window + coordinates", async () => {
    await makeSandbox("r7-t2-05");
    const mod = await probeContractTarget<SpatialBindingModuleLike>(
      CONTRACT_TARGETS.spatialBinding,
    );
    const binder = instantiateSpatialBinder(mod, {
      getCursorPosition: async () => ({ x: 500, y: 400 }),
      getWindowAt: async () => ({ id: "win-gl", app: "blender", title: "Scene.blend" }),
      getElementAtPoint: async () => {
        throw new Error("AT-SPI unavailable on Wayland surface");
      },
    });

    const ctx = await captureSpatial(binder, 500, 400);
    expect(ctx).not.toBeNull();
    expect(ctx?.window?.app).toBe("blender");
    expect(ctx?.element ?? null).toBeNull();
    expect(ctx?.degraded).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // F7.2: Barge-In Voice + First-Class CLI Boundaries
  // ---------------------------------------------------------------------------

  it("T2-06 [F7.2] astra CLI rejects invalid model specs, invalid routing modes, empty run prompts, and unknown commands without corrupting config", async () => {
    const sb = await makeSandbox("r7-t2-06");

    const beforeModels = await spawnAstraCli(sb, ["models", "list", "--standalone", "--json"]);
    expect(beforeModels.exitCode).toBe(0);
    const beforeRouting = await spawnAstraCli(sb, ["routing", "get", "--standalone", "--json"]);
    expect(beforeRouting.exitCode).toBe(0);

    const badCases: readonly (readonly string[])[] = [
      ["models", "bind", "t1", "bad-spec", "--standalone"],
      ["routing", "allow", "*.txt", "bogus-mode", "--standalone"],
      ["run", "--standalone"],
      ["unknown-cmd"],
    ];

    for (const args of badCases) {
      const res = await spawnAstraCli(sb, args);
      expect(res.exitCode).toBe(1);
      expect(res.stderr.trim().length).toBeGreaterThan(0);
    }

    const afterModels = await spawnAstraCli(sb, ["models", "list", "--standalone", "--json"]);
    expect(afterModels.json()).toEqual(beforeModels.json());
    const afterRouting = await spawnAstraCli(sb, ["routing", "get", "--standalone", "--json"]);
    expect(afterRouting.json()).toEqual(beforeRouting.json());
  });

  it("T2-07 [F7.2] Daemon IPC rejects wrong-token, malformed JSON, array payload, and >1 MiB oversized frames without crashing", async () => {
    const sb = await makeSandbox("r7-t2-07");
    const daemon = await startDaemonClient(sb, { mode: "in-process" });
    try {
      let wrongTokErr: unknown;
      try {
        await daemon.rpc("health", {}, "invalid-token");
      } catch (err) {
        wrongTokErr = err;
      }
      expect(wrongTokErr).toBeInstanceOf(Error);
      expect((wrongTokErr as Error & { code?: unknown }).code).toBe(-32001);

      const malformedResp = await daemon.rawSocketExchange("{bad-json\n");
      expect(malformedResp).toContain("-32700");

      const arrayResp = await daemon.rawSocketExchange("[1, 2, 3]\n");
      expect(arrayResp).toContain("-32600");

      const oversizedPayload = `${JSON.stringify({
        id: 77,
        method: "health",
        token: daemon.token,
        params: { pad: "a".repeat(1024 * 1024 + 128) },
      })}\n`;
      const oversizedResp = await daemon.rawSocketExchange(oversizedPayload);
      expect(oversizedResp).toContain("-32600");
      expect(oversizedResp).toContain("1 MiB");

      const healthAfter = await daemon.rpc<{ ok: boolean }>("health");
      expect(healthAfter.ok).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  it("T2-08 [F7.2] BargeInController resets consecutive speech counter on transient noise spike (<120ms) and ignores low-residual echo", async () => {
    await makeSandbox("r7-t2-08");
    const aecMod = await probeTargetModule<VoiceAecModuleLike>(
      "src/core/voice/aec.ts",
      "VoiceAec",
      ["BargeInController"],
    );

    const controller = new aecMod.BargeInController();
    controller.beginSpeaking("Long reply that should not stop on a cough.", 4000, 1000);

    // 2 speech frames (64ms)
    expect(
      controller.processFrame({ speechProbability: 0.9, residualRms: 0.05, nowMs: 1100 }),
    ).toBeNull();
    expect(
      controller.processFrame({ speechProbability: 0.9, residualRms: 0.05, nowMs: 1132 }),
    ).toBeNull();

    // Low-residual echo frame resets consecutive speech counter
    expect(
      controller.processFrame({ speechProbability: 0.9, residualRms: 0.005, nowMs: 1164 }),
    ).toBeNull();

    // 3 more valid frames (96ms) -> still < 120ms, so no trigger
    expect(
      controller.processFrame({ speechProbability: 0.9, residualRms: 0.05, nowMs: 1196 }),
    ).toBeNull();
    expect(
      controller.processFrame({ speechProbability: 0.9, residualRms: 0.05, nowMs: 1228 }),
    ).toBeNull();
    expect(
      controller.processFrame({ speechProbability: 0.9, residualRms: 0.05, nowMs: 1260 }),
    ).toBeNull();
    expect(controller.speaking).toBe(true);

    // 4th consecutive frame (128ms) -> triggers barge-in
    const ev = controller.processFrame({ speechProbability: 0.9, residualRms: 0.05, nowMs: 1292 });
    expect(ev).not.toBeNull();
    expect(controller.speaking).toBe(false);
  });

  it("T2-09 [F7.2] NlmsEchoCanceller handles zero-energy reference and mismatched frame lengths safely without NaN propagation", async () => {
    await makeSandbox("r7-t2-09");
    const aecMod = await probeTargetModule<VoiceAecModuleLike>(
      "src/core/voice/aec.ts",
      "VoiceAec",
      ["NlmsEchoCanceller"],
    );

    const aec = new aecMod.NlmsEchoCanceller({ filterLength: 32 });
    const mic = new Float32Array(256);
    for (let i = 0; i < mic.length; i += 1) {
      mic[i] = 0.2 * Math.sin(i * 0.1);
    }
    const shortZeroRef = new Float32Array(64);
    const out = aec.process(mic, shortZeroRef);

    expect(out.length).toBe(mic.length);
    for (let i = 0; i < out.length; i += 1) {
      expect(Number.isFinite(out[i])).toBe(true);
    }

    aec.reset();
    const emptyOut = aec.process(new Float32Array(0), new Float32Array(0));
    expect(emptyOut.length).toBe(0);
  });

  it("T2-10 [F7.2] Speaker.interrupt() is idempotent when idle and wake gate rejects low SNR, wrong speaker, and TV dialogue", async () => {
    await makeSandbox("r7-t2-10");
    const speakerMod = await probeTargetModule<SpeakerModuleLike>(
      "src/core/voice/speaker.ts",
      "Speaker",
      ["Speaker"],
    );
    const aecMod = await probeTargetModule<VoiceAecModuleLike>(
      "src/core/voice/aec.ts",
      "VoiceAec",
      ["evaluateWakeRoomGate"],
    );

    const bargeIns: SpeakerReportLike[] = [];
    let resolveAudio!: () => void;
    const audioSeen = new Promise<void>((res) => {
      resolveAudio = res;
    });

    const speaker = new speakerMod.Speaker({
      backend: {
        label: "test",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: new Float32Array(16_000), sampleRate: 16_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      },
      language: "en",
      onAudio: () => resolveAudio(),
      onBargeIn: (ev) => bargeIns.push(ev),
      onError: () => undefined,
    });

    expect(speaker.interrupt()).toBeNull();
    speaker.say("Testing double interrupt safety.");
    await audioSeen;

    const first = speaker.interrupt(Date.now() + 250);
    const second = speaker.interrupt(Date.now() + 300);
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    expect(bargeIns).toHaveLength(1);

    const lowSnr = aecMod.evaluateWakeRoomGate({
      text: "Hey Astra, check status",
      signalRms: 0.012,
      noiseFloorRms: 0.01,
      speakerCosine: 0.9,
    });
    expect(lowSnr.accepted).toBe(false);

    const wrongSpeaker = aecMod.evaluateWakeRoomGate({
      text: "Hey Astra, check status",
      signalRms: 0.2,
      noiseFloorRms: 0.01,
      speakerCosine: 0.5,
    });
    expect(wrongSpeaker.accepted).toBe(false);

    const tvDialogue = aecMod.evaluateWakeRoomGate({
      text: "The TV news anchor said hello",
      signalRms: 0.2,
      noiseFloorRms: 0.01,
      speakerCosine: 0.9,
    });
    expect(tvDialogue.accepted).toBe(false);

    const validWake = aecMod.evaluateWakeRoomGate({
      text: "Hey Astra, check status",
      signalRms: 0.2,
      noiseFloorRms: 0.01,
      speakerCosine: 0.9,
    });
    expect(validWake.accepted).toBe(true);
    expect(validWake.remainder).toBe("check status");
  });

  // ---------------------------------------------------------------------------
  // F7.3: Focus-Aware Digest Batching Boundaries
  // ---------------------------------------------------------------------------

  it("T2-11 [F7.3] AttentionArbiter bounds digest queue at maxDigest (evicting oldest) and flushDigest on empty queue is an idempotent no-op", async () => {
    await makeSandbox("r7-t2-11");
    const mod = await probeContractTarget<AttentionModuleLike>(CONTRACT_TARGETS.attention);
    const arbiter = new mod.AttentionArbiter({ maxDigest: 3 });
    const focusSignals: AttentionSignalsLike = {
      gameActive: false,
      voiceActive: false,
      screenLocked: false,
      idleSeconds: 0,
      phoneOnLan: false,
      activeApp: "vscode",
      focusMinutes: 15,
    };

    for (let i = 0; i < 5; i += 1) {
      arbiter.route(
        { id: `d${i}`, kind: "note", urgency: "digestible", text: `Update ${i}` },
        focusSignals,
      );
    }

    expect(arbiter.queuedCount).toBe(3);
    expect(arbiter.queuedDigest().map((d) => d.id)).toEqual(["d2", "d3", "d4"]);

    const firstFlush = arbiter.flushDigest();
    expect(firstFlush.count).toBe(3);
    expect(arbiter.queuedCount).toBe(0);

    const secondFlush = arbiter.flushDigest();
    expect(secondFlush).toEqual({ count: 0, summary: "", items: [] });
  });

  it("T2-12 [F7.3] AttentionArbiter suppresses non-critical digestible notifications during conversational voice mode while delivering timely/critical", async () => {
    await makeSandbox("r7-t2-12");
    const mod = await probeContractTarget<AttentionModuleLike>(CONTRACT_TARGETS.attention);
    const arbiter = new mod.AttentionArbiter();
    const voiceSignals: AttentionSignalsLike = {
      gameActive: false,
      voiceActive: true,
      screenLocked: false,
      idleSeconds: 0,
      phoneOnLan: false,
    };

    const dig = arbiter.route(
      { id: "v1", kind: "feed", urgency: "digestible", text: "Background digest item" },
      voiceSignals,
    );
    const timely = arbiter.route(
      { id: "v2", kind: "reminder", urgency: "timely", text: "Meeting in 2 minutes" },
      voiceSignals,
    );
    const crit = arbiter.route(
      { id: "v3", kind: "security", urgency: "critical", text: "Critical alert" },
      voiceSignals,
    );

    expect(dig).toMatchObject({ state: "conversational", action: "queue_digest", wakeGpu: false });
    expect(timely).toMatchObject({
      state: "conversational",
      action: "deliver_desktop",
      wakeGpu: true,
    });
    expect(crit).toMatchObject({
      state: "conversational",
      action: "deliver_desktop",
      wakeGpu: true,
    });
  });

  it("T2-13 [F7.3] Initiative deduplicates repeated keyed alerts within 6h, drops oldest held beyond MAX_HELD (20), and propagates outsideText on release", async () => {
    await makeSandbox("r7-t2-13");
    const mod = await probeTargetModule<InitiativeModuleLike>(
      "src/core/initiative.ts",
      "Initiative",
      ["Initiative"],
    );

    let dnd = true;
    let clockMs = 1_000_000;
    const deliveries: { text: string; outsideText: boolean; plain: string }[] = [];
    const initiative = new mod.Initiative({
      deliver: (text, opts) => deliveries.push({ text, ...opts }),
      whenFree: async () => undefined,
      doNotDisturb: () => dnd,
      now: () => clockMs,
    });

    expect(
      initiative.raise({
        kind: "alert",
        text: "Disk almost full",
        requested: false,
        key: "disk-full",
      }),
    ).toBe(true);
    clockMs += 60_000;
    expect(
      initiative.raise({
        kind: "alert",
        text: "Disk almost full",
        requested: false,
        key: "disk-full",
      }),
    ).toBe(false);

    for (let i = 0; i < 25; i += 1) {
      initiative.raise({
        kind: "alert",
        text: `Event ${i}`,
        requested: false,
        key: `k${i}`,
        outsideText: i === 24,
      });
    }
    expect(initiative.heldCount).toBe(20);
    // k0 was evicted when held exceeded 20, so it can be raised again
    expect(
      initiative.raise({
        kind: "alert",
        text: "Re-raised k0",
        requested: false,
        key: "k0",
      }),
    ).toBe(true);
    expect(initiative.heldCount).toBe(20);

    dnd = false;
    initiative.release();
    await new Promise((res) => setTimeout(res, 25));

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.outsideText).toBe(true);
  });

  it("T2-14 [F7.3] Initiative enforces adaptive calibratedThresholds (tauSpeak) to hold low-confidence unsolicited events while passing requested events", async () => {
    await makeSandbox("r7-t2-14");
    const mod = await probeTargetModule<InitiativeModuleLike>(
      "src/core/initiative.ts",
      "Initiative",
      ["Initiative"],
    );

    const deliveries: { text: string; outsideText: boolean; plain: string }[] = [];
    const initiative = new mod.Initiative({
      deliver: (text, opts) => deliveries.push({ text, ...opts }),
      whenFree: async () => undefined,
      doNotDisturb: () => false,
      calibratedThresholds: () => ({ tauSpeak: 0.75 }),
    });

    expect(
      initiative.raise({
        kind: "briefing",
        text: "Low confidence suggestion",
        requested: false,
        confidence: 0.4,
        contextBucket: "coding",
      }),
    ).toBe(true);
    expect(initiative.heldCount).toBe(1);
    expect(deliveries).toHaveLength(0);

    expect(
      initiative.raise({
        kind: "reminder",
        text: "User-requested reminder",
        requested: true,
        confidence: 0.1,
        contextBucket: "coding",
      }),
    ).toBe(true);
    await new Promise((res) => setTimeout(res, 25));

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.text).toBe("User-requested reminder");
    expect(initiative.heldCount).toBe(1);
  });

  it("T2-15 [F7.3] Focus-aware interruption budget caps repeated timely alerts within a quiet window and rolls excess into digest", async () => {
    await makeSandbox("r7-t2-15");
    const attentionMod = await probeContractTarget<AttentionModuleLike>(CONTRACT_TARGETS.attention);
    await probeTargetModule<InitiativeModuleLike>("src/core/initiative.ts", "Initiative", [
      "Initiative",
    ]);

    let nowMs = 100_000;
    const arbiter = new attentionMod.AttentionArbiter({
      now: () => new Date(nowMs),
      maxInterruptionsPerHour: 2,
      interruptionBudget: 2,
    });

    const idleSignals: AttentionSignalsLike = {
      gameActive: false,
      voiceActive: false,
      screenLocked: false,
      idleSeconds: 5,
      phoneOnLan: false,
      activeApp: "firefox",
    };

    const decisions: AttentionDecisionLike[] = [];
    for (let i = 0; i < 5; i += 1) {
      nowMs += 1_000;
      decisions.push(
        arbiter.route(
          { id: `t${i}`, kind: "alert", urgency: "timely", text: `Timely ping ${i}` },
          idleSignals,
        ),
      );
    }

    const batchedCount = decisions.filter((d) => d.action === "queue_digest").length;
    if (batchedCount === 0) {
      throw new ContractMismatchError(
        "AttentionArbiter",
        "src/core/attention.ts",
        "M5 interruption-budget throttling not implemented yet: rapid timely alerts were not capped or rolled into digest.",
      );
    }
    expect(batchedCount).toBeGreaterThanOrEqual(3);
  });

  // ---------------------------------------------------------------------------
  // F7.4: "Show Me How" & Screen-Reader Accessibility Boundaries
  // ---------------------------------------------------------------------------

  it("T2-16 [F7.4] GuidedCoach handles step index underflow/overflow, duplicate stop(), and unknown session IDs gracefully without throwing", async () => {
    await makeSandbox("r7-t2-16");
    const mod = await probeContractTarget<GuidedCoachModuleLike>(CONTRACT_TARGETS.guidedCoach);
    const coach = instantiateGuidedCoach(mod);

    if (typeof coach.start !== "function" || typeof coach.stop !== "function") {
      throw new ContractMismatchError(
        "GuidedCoach",
        CONTRACT_TARGETS.guidedCoach.relPath,
        "Expected GuidedCoach.start() and stop() methods.",
      );
    }

    const session = await coach.start("Single step check");
    expect(typeof session.sessionId).toBe("string");
    expect((session.sessionId ?? "").trim().length).toBeGreaterThan(0);
    const initialIdx =
      session.stepIndex ?? session.currentStep?.stepIndex ?? session.currentStep?.index;
    expect(initialIdx).toBe(0);

    const underflowStep = await coach.prevStep?.(session.sessionId);
    expect(underflowStep).not.toBeNull();
    expect(underflowStep?.stepIndex ?? underflowStep?.index).toBe(0);

    const totalSteps = session.totalSteps ?? session.steps?.length ?? 1;
    const finalIdx = Math.max(0, totalSteps - 1);
    let lastOverflowStep: GuidedCoachStepLike | null | undefined = null;
    for (let i = 0; i < 20; i += 1) {
      const next = await coach.nextStep?.(session.sessionId);
      if (i === 0 && totalSteps > 1) {
        expect(next).not.toBeNull();
        expect(next?.stepIndex ?? next?.index).toBe(1);
      }
      if (next !== null && next !== undefined) {
        const idx = next.stepIndex ?? next.index;
        expect(typeof idx).toBe("number");
        expect(idx).toBeLessThanOrEqual(finalIdx);
      }
      lastOverflowStep = next;
    }
    const overflowHandled =
      lastOverflowStep === null ||
      (lastOverflowStep !== undefined &&
        (lastOverflowStep.stepIndex ?? lastOverflowStep.index) === finalIdx);
    expect(overflowHandled).toBe(true);

    await coach.stop(session.sessionId);
    await coach.stop(session.sessionId);

    const stoppedSession = coach.getSession?.(session.sessionId ?? "") ?? null;
    expect(stoppedSession === null || stoppedSession.active === false).toBe(true);
    expect(await coach.nextStep?.(session.sessionId)).toBeNull();
    expect(coach.getSession?.("nonexistent-session-id") ?? null).toBeNull();
  });

  it("T2-17 [F7.4] GuidedCoach re-targets or pauses safely when target window closes or moves mid-tutorial instead of highlighting stale coordinates", async () => {
    await makeSandbox("r7-t2-17");
    const mod = await probeContractTarget<GuidedCoachModuleLike>(CONTRACT_TARGETS.guidedCoach);
    let windowPresent = true;
    const coach = instantiateGuidedCoach(mod, {
      resolveWindow: async () =>
        windowPresent ? { id: "w1", x: 10, y: 10, width: 400, height: 300 } : null,
    });

    if (typeof coach.start !== "function" || typeof coach.nextStep !== "function") {
      throw new ContractMismatchError(
        "GuidedCoach",
        CONTRACT_TARGETS.guidedCoach.relPath,
        "Expected GuidedCoach.start() and nextStep() methods.",
      );
    }

    const session = await coach.start("Walkthrough target");
    windowPresent = false;
    const next = await coach.nextStep(session.sessionId);
    const isSafeReanchor =
      next === null ||
      next.reanchorRequired === true ||
      next.status === "paused" ||
      next.status === "reanchor" ||
      next.highlight === null;
    expect(isSafeReanchor).toBe(true);
  });

  it("T2-18 [F7.4] GuidedCoach never leaks secrets or unescaped HTML into step-highlight overlay or ARIA announcements", async () => {
    await makeSandbox("r7-t2-18");
    const mod = await probeContractTarget<GuidedCoachModuleLike>(CONTRACT_TARGETS.guidedCoach);
    const coach = instantiateGuidedCoach(mod, {
      getTargetLabel: async () =>
        "<script>alert(1)</script> Bearer sk-live-secret-token-1234567890",
    });

    if (typeof coach.start !== "function") {
      throw new ContractMismatchError(
        "GuidedCoach",
        CONTRACT_TARGETS.guidedCoach.relPath,
        "Expected GuidedCoach.start() method.",
      );
    }

    const session = await coach.start("Inspect form button");
    expect(typeof session.sessionId).toBe("string");
    expect((session.sessionId ?? "").trim().length).toBeGreaterThan(0);
    const step = session.currentStep ?? session.steps?.[0] ?? null;
    expect(step).not.toBeNull();
    const instruction = (step?.instruction ?? "").trim();
    const ariaAnnouncement = (step?.ariaAnnouncement ?? "").trim();
    const spokenDescription = (step?.spokenDescription ?? "").trim();
    expect(instruction.length).toBeGreaterThan(0);
    expect(ariaAnnouncement.length).toBeGreaterThan(0);
    expect(spokenDescription.length).toBeGreaterThan(0);
    expect(step?.highlight).not.toBeNull();
    expect(step?.highlight?.label ?? "").not.toContain("<script>");

    const serialized = JSON.stringify(session);
    expect(serialized).not.toContain("<script>");
    expect(serialized).not.toContain("alert(1)");
    assertNoSecretsInOutput(serialized, ["sk-live-secret-token-1234567890"]);
  });

  it("T2-19 [F7.4] Renderer HTML enforces strict CSP, keeps streaming #reply aria-live='off', and labels every toolbar and dialog control", async () => {
    await makeSandbox("r7-t2-19");
    const htmlPath = assertFileExists("src/renderer/index.html", "RendererHtml");
    const html = await readFile(htmlPath, "utf8");

    const cspMatch = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i.exec(html);
    expect(cspMatch?.[1]).toBeDefined();
    const csp = cspMatch?.[1] ?? "";
    expect(csp).toContain("default-src 'self'");
    const scriptSrc = /script-src\s+([^;]+)/i.exec(csp)?.[1] ?? "";
    expect(scriptSrc).not.toContain("'unsafe-inline'");

    expect(html).toMatch(/id="reply"[^>]*aria-live="off"/);
    expect(html).toMatch(/id="log-list"[^>]*aria-live="off"/);
    expect(html).toMatch(/id="reply-aloud"[^>]*aria-live="polite"/);
    expect(html).toMatch(
      /id="ai-report-dialog"[^>]*role="dialog"[^>]*aria-label="Report AI Output"/,
    );

    for (const btnId of ["tb-ptt", "tb-avatar-only", "tb-click-through", "tb-hands-off"] as const) {
      const btnPattern = new RegExp(
        `id="${btnId}"[^>]*title="[^"]+"[^>]*aria-pressed="(?:true|false)"`,
      );
      expect(html).toMatch(btnPattern);
    }
  });

  it("T2-20 [F7.4] Speech-text prosody parser caps excessive gain/pauses and handles malformed bracket tags safely for screen-reader/voice output", async () => {
    await makeSandbox("r7-t2-20");
    const speechMod = await probeTargetModule<SpeechTextModuleLike>(
      "src/core/voice/speechText.ts",
      "SpeechText",
      ["cleanForSpeech", "parseProsodyScript"],
    );

    const emptyCleaned = speechMod.cleanForSpeech("   \n\t   ");
    expect(emptyCleaned).toBe("");

    const malformed = speechMod.parseProsodyScript("[emphasis] [pause 999999ms] Hello [unclosed", {
      lateNight: true,
    });
    expect(malformed.gainScale).toBeLessThanOrEqual(0.55);
    expect(malformed.pausesMs).toEqual([2500]);
    expect(malformed.speakText).toBe("Hello [unclosed");
    expect(malformed.gestureHints).toContain("nod");
  });
});
