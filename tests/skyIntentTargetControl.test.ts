import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentQueueManager } from "../src/core/agentQueueCore.ts";
import { AntiCheatBoundaryGuard } from "../src/core/antiCheatGuard.ts";
import {
  classifyControlCommand,
  ControlSeparationController,
} from "../src/core/controlSeparation.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { GuidedCoach, type CoachOverlayPayload } from "../src/core/guidedCoachCore.ts";
import {
  createInterruptionHold,
  HOLD_CALLED_LIMIT_MS,
  HOLD_CAP_MS,
  HOLD_IDLE_LIMIT_MS,
} from "../src/core/interruptionHold.ts";
import { SemanticResolver, type PriorityTier } from "../src/core/semanticBridge.ts";
import { SharedAttention } from "../src/core/sharedAttention.ts";
import {
  createNeutralProgressCue,
  createRevisionPinnedPrefetchExecutors,
  detectMidSpeechCorrection,
  isReadOnlySpeculativeTool,
  SpeculativeIntentCoordinator,
} from "../src/core/speculativeIntent.ts";
import {
  computeUnifiedTargetGazeSignal,
  UnifiedTargetBindingRegistry,
  type UnifiedTargetGazeSignal,
} from "../src/core/unifiedTargetBinding.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("@babylonjs/core/Engines/engine", async () => {
  const { NullEngine } = await import("@babylonjs/core/Engines/nullEngine");
  class HeadlessTestEngine extends NullEngine {
    override getDeltaTime(): number {
      return 33;
    }
  }
  return { Engine: HeadlessTestEngine };
});

vi.mock("babylon-mmd/esm/Loader/sdefInjector", () => ({
  SdefInjector: { OverrideEngineCreateEffect: () => undefined },
}));

vi.mock("babylon-mmd/esm/Runtime/Optimized/mmdWasmInstance", () => ({
  GetMmdWasmInstance: () => Promise.reject(new Error("headless test: skip bullet wasm")),
}));

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  vi.restoreAllMocks();
});

describe("Deliverable 1: Revision-Pinned Speculative Mid-Speech Prep", () => {
  it("aborts superseded revision on mid-utterance self-correction and unconditionally discards late-arriving stale results", async () => {
    const acceptedResults: unknown[] = [];
    const discardedReasons: string[] = [];
    const coordinator = new SpeculativeIntentCoordinator({
      onResultAccepted: (r) => acceptedResults.push(r),
      onResultDiscarded: (r) => discardedReasons.push(`${r.requestRevision}:${r.reason}`),
    });

    const started = coordinator.beginUtterance("open the failed build for Server");
    expect(started.requestRevision).toBe(1);
    expect(started.targetName).toBe("Server");

    // Simulate a slow read-only candidate lookup for "Server" that IGNORES AbortSignal
    // and resolves late after the user corrects to "Editor".
    let resolveLateServer!: (val: { target: string; runId: string }) => void;
    let rev1SignalAborted = false;
    const rev1Promise = coordinator.runSpeculativeRead(
      {
        toolName: "build_candidates_read",
        query: "open the failed build for Server",
        targetName: "Server",
      },
      (ctx) => {
        ctx.signal.addEventListener("abort", () => {
          rev1SignalAborted = true;
        });
        return new Promise<{ target: string; runId: string }>((resolve) => {
          resolveLateServer = resolve;
        });
      },
    );

    // Mid-utterance self-correction: "Server, sorry, Editor"
    const update = coordinator.updateSpeech(
      "open the failed build for Server, sorry, Editor",
    );
    expect(update.superseded).toBe(true);
    expect(update.abortedJobs).toBe(1);
    expect(rev1SignalAborted).toBe(true);
    expect(update.requestRevision).toBe(2);
    expect(update.previousTarget).toBe("Server");
    expect(update.boundTarget).toBe("Editor");
    expect(update.correction.corrected).toBe(true);
    expect(update.correction.finalTarget).toBe("Editor");

    // Launch fresh read-only resolution for "Editor" at revision 2.
    const rev2Outcome = await coordinator.runSpeculativeRead(
      {
        toolName: "build_candidates_read",
        query: "open the failed build for Editor",
        targetName: "Editor",
      },
      async () => ({ target: "Editor", runId: "build-editor-402" }),
    );
    expect(rev2Outcome.accepted).toBe(true);
    expect(rev2Outcome.requestRevision).toBe(2);
    expect(rev2Outcome.value).toEqual({ target: "Editor", runId: "build-editor-402" });

    // Now inject the late-arriving stale rev-1 result (Gander / Sage-Interaction hazard).
    resolveLateServer({ target: "Server", runId: "build-server-stale-101" });
    const rev1Outcome = await rev1Promise;
    expect(rev1Outcome.accepted).toBe(false);
    expect(rev1Outcome.reason).toBe("stale_revision");
    expect(rev1Outcome.value).toBeNull();

    // Also test out-of-band external worker ingestion with superseded revision.
    const externalStale = coordinator.ingestExternalResult({
      requestRevision: 1,
      toolName: "build_status_read",
      targetName: "Server",
      value: { status: "failed", stale: true },
    });
    expect(externalStale.accepted).toBe(false);
    expect(externalStale.reason).toBe("stale_revision");

    // Current revision results contain ONLY rev-2 Editor, NEVER stale rev-1 Server.
    const current = coordinator.getCurrentRevisionResults();
    expect(current).toHaveLength(1);
    expect(current[0]?.requestRevision).toBe(2);
    expect(current[0]?.targetName).toBe("Editor");
    expect(acceptedResults).toHaveLength(1);
    expect(discardedReasons).toContain("1:stale_revision");
    expect(coordinator.getTelemetry().staleResultsDiscarded).toBeGreaterThanOrEqual(2);
    expect(coordinator.getTelemetry().abortedRevisions).toBe(1);
  });

  it("detects natural mid-speech correction phrasings ('wait, not Server, Editor', 'actually...') and pins prefetch executors", async () => {
    expect(detectMidSpeechCorrection("wait, not Server, Editor")).toMatchObject({
      corrected: true,
      supersededTarget: "Server",
      finalTarget: "Editor",
    });
    expect(detectMidSpeechCorrection("open Server, actually Editor")).toMatchObject({
      corrected: true,
      supersededTarget: "Server",
      finalTarget: "Editor",
    });
    expect(detectMidSpeechCorrection("actually, check Shipping")).toMatchObject({
      corrected: true,
      finalTarget: "Shipping",
    });

    const coordinator = new SpeculativeIntentCoordinator();
    let releaseFirst!: (v: unknown) => void;
    const wrapped = createRevisionPinnedPrefetchExecutors(coordinator, {
      build_status_read: ({ query }) => {
        if (query.includes("Server") && !query.includes("Editor")) {
          return new Promise((resolve) => {
            releaseFirst = resolve;
          });
        }
        return Promise.resolve({ target: "Editor", ok: true });
      },
    });

    const buildStatusExec = wrapped.build_status_read;
    expect(buildStatusExec).toBeDefined();
    if (!buildStatusExec) throw new Error("Expected wrapped build_status_read executor");

    const controller1 = new AbortController();
    const firstCall = buildStatusExec({
      kind: "build_status_read",
      query: "open the failed build for Server",
      signal: controller1.signal,
    });

    const controller2 = new AbortController();
    const secondResult = await buildStatusExec({
      kind: "build_status_read",
      query: "open the failed build for Server, sorry, Editor",
      signal: controller2.signal,
    });
    expect(secondResult).toEqual({ target: "Editor", ok: true });

    releaseFirst({ target: "Server", stale: true });
    await expect(firstCall).rejects.toThrow(/discarded/i);
  });

  it("rejects ALL mutating, side-effecting, and cloud-egress tools fail-closed during speculative prep", async () => {
    const coordinator = new SpeculativeIntentCoordinator();
    coordinator.beginUtterance("open the failed build for Server");
    let executorCalls = 0;

    const mutatingTools = [
      "click",
      "ui_click",
      "press",
      "type",
      "key",
      "write_file",
      "delete_file",
      "run_command",
      "shell",
      "send_message",
      "focus_window",
      "open_url",
      "apply_patch",
    ];

    for (const toolName of mutatingTools) {
      expect(isReadOnlySpeculativeTool(toolName)).toBe(false);
      const res = await coordinator.runSpeculativeRead(
        { toolName, query: "open Server" },
        () => {
          executorCalls += 1;
          return { mutated: true };
        },
      );
      expect(res.accepted).toBe(false);
      expect(res.reason).toBe("mutating_tool_blocked");
      expect(res.value).toBeNull();
    }

    // Even an allowlisted name flagged as mutating / side-effecting MUST fail closed.
    const flaggedMutating = await coordinator.runSpeculativeRead(
      { toolName: "build_status_read", query: "Server", mutating: true },
      () => {
        executorCalls += 1;
        return { mutated: true };
      },
    );
    expect(flaggedMutating.accepted).toBe(false);
    expect(flaggedMutating.reason).toBe("mutating_tool_blocked");

    const cloudEgress = await coordinator.runSpeculativeRead(
      { toolName: "memory_recall", query: "Server", requiresCloudEgress: true, audioTaint: true },
      () => {
        executorCalls += 1;
        return { cloud: true };
      },
    );
    expect(cloudEgress.accepted).toBe(false);
    expect(cloudEgress.reason).toBe("cloud_egress_blocked");

    // Non-read-only kind passed to createRevisionPinnedPrefetchExecutors throws immediately.
    expect(() =>
      createRevisionPinnedPrefetchExecutors(coordinator, {
        ["write_file" as "memory_recall"]: async () => "nope",
      }),
    ).toThrow(/non-read-only/i);

    expect(executorCalls).toBe(0);
    expect(coordinator.getTelemetry().mutatingToolsRejected).toBe(mutatingTools.length + 1);
    expect(coordinator.getTelemetry().cloudEgressRejected).toBe(1);
  });

  it("emits neutral progress cues without leaking unverified completion claims and refuses declined requests as success", () => {
    const emittedCues: string[] = [];
    const coordinator = new SpeculativeIntentCoordinator({
      onProgressCue: (cue) => emittedCues.push(cue.text),
    });
    coordinator.beginUtterance("open the failed build for Editor");

    // Attempting to inject an unverified completion claim into a progress cue is scrubbed.
    const sanitizedCue = createNeutralProgressCue({
      requestRevision: 1,
      operation: "open error",
      targetName: "Editor",
      customText: "Done! I opened and fixed Editor for you.",
    });
    expect(sanitizedCue.claimsCompletion).toBe(false);
    expect(sanitizedCue.verified).toBe(false);
    expect(sanitizedCue.text).not.toMatch(/\b(?:done|opened|fixed)\b/i);
    expect(sanitizedCue.text).toMatch(/checking/i);

    const pending = coordinator.beginVerificationCheck({
      operation: "open build error",
      targetName: "Editor",
    });
    expect(pending.progressCue.claimsCompletion).toBe(false);
    expect(pending.progressCue.verified).toBe(false);
    expect(emittedCues).toHaveLength(1);

    // Declined notification/permission must NEVER become a verified success.
    const declined = coordinator.resolveVerificationCheck(pending.checkId, {
      status: "declined",
      reason: "User declined OS notification permission.",
    });
    expect(declined.accepted).toBe(true);
    expect(declined.declined).toBe(true);
    expect(declined.canReportSuccess).toBe(false);

    // Superseded check from an older revision is rejected fail-closed.
    const pendingOld = coordinator.beginVerificationCheck({
      operation: "check build",
      targetName: "Editor",
    });
    coordinator.abortActive("superseded");
    const stale = coordinator.resolveVerificationCheck(pendingOld.checkId, {
      status: "verified",
    });
    expect(stale.accepted).toBe(false);
    expect(stale.status).toBe("discarded_stale");
    expect(stale.canReportSuccess).toBe(false);
  });

  it("rejects control-command tails ('Server, actually leave my mouse alone'), WhisperInject audioTaint, and rev-0 pre-utterance ingestion fail-closed", async () => {
    // 1. Comma STT variant of flagship demo must NOT bind "leave" as a target correction!
    const demoVariant = detectMidSpeechCorrection(
      "Open the error for Server, actually leave my mouse alone",
    );
    expect(demoVariant.corrected).toBe(false);
    expect(demoVariant.finalTarget).toBeNull();

    const fullDemoVariant = detectMidSpeechCorrection(
      "Open the error for the Server target, actually leave my mouse alone and keep watching quietly while I play.",
    );
    expect(fullDemoVariant.corrected).toBe(false);
    expect(fullDemoVariant.finalTarget).toBeNull();

    // 2. Pre-utterance rev-0 ingestion fails closed (consistent with isRevisionCurrent(0) === false).
    const freshCoordinator = new SpeculativeIntentCoordinator();
    expect(freshCoordinator.getActiveRevision()).toBe(0);
    expect(freshCoordinator.isRevisionCurrent(0)).toBe(false);
    const rev0 = freshCoordinator.ingestExternalResult({
      requestRevision: 0,
      toolName: "build_status_read",
      targetName: "Server",
      value: { stale: true },
    });
    expect(rev0.accepted).toBe(false);
    expect(rev0.reason).toBe("stale_revision");
    expect(rev0.value).toBeNull();

    // 3. WhisperInject audioTaint === true fails closed even on local read-only tools.
    freshCoordinator.beginUtterance("open the failed build for Server");
    let taintedExecCalled = 0;
    const tainted = await freshCoordinator.runSpeculativeRead(
      {
        toolName: "build_status_read",
        query: "open the failed build for Server",
        audioTaint: true,
      },
      () => {
        taintedExecCalled += 1;
        return { shouldNeverRun: true };
      },
    );
    expect(tainted.accepted).toBe(false);
    expect(tainted.reason).toBe("audio_taint_blocked");
    expect(tainted.value).toBeNull();
    expect(taintedExecCalled).toBe(0);
    expect(freshCoordinator.getTelemetry().audioTaintRejected).toBe(1);
  });
});

describe("Deliverable 2: Unified Target Binding (Show -> Gaze -> Moved-Window Action -> Takeover)", () => {
  it("carries one UnifiedTargetBinding from show-me -> GuidedCoach highlight/gaze -> moved window (100,100)->(640,320) -> fresh SemanticBridge re-resolution with zero stale clicks", async () => {
    const sharedAttention = new SharedAttention({
      now: () => new Date("2026-12-15T03:30:00.000Z"),
    });
    sharedAttention.observeActiveWindow({
      app: "UnrealEditor",
      title: "HorizonGame - Unreal Editor",
      windowId: "win-ue-server-1",
      pid: 4242,
    });

    // Window initially at (100, 100), failing Server build error control at (140, 180, 320, 44).
    let liveWindow = {
      id: "win-ue-server-1",
      app: "UnrealEditor",
      title: "HorizonGame - Unreal Editor",
      x: 100,
      y: 100,
      width: 900,
      height: 640,
    };
    let liveControlBounds = { x: 140, y: 180, width: 320, height: 44 };

    const bound = sharedAttention.bindUnifiedTarget({
      controlIdentity: {
        controlId: "ue:output-log:error-server-l42",
        role: "listitem",
        name: "Server target error: ServerNetDriver.cpp(42)",
        selector: "#output-log-error-server-42",
        file: "Source/HorizonGame/ServerNetDriver.cpp",
        line: 42,
      },
      bounds: liveControlBounds,
      windowBounds: {
        x: liveWindow.x,
        y: liveWindow.y,
        width: liveWindow.width,
        height: liveWindow.height,
      },
      taskRevision: 7,
      requestRevision: 3,
      branch: "main",
      targetName: "Server",
      buildStatus: "failed",
      errorSummary: "C2065 undeclared identifier in ServerNetDriver.cpp:42",
    });

    expect(bound).not.toBeNull();
    if (!bound) throw new Error("Expected non-null UnifiedTargetBinding");
    expect(bound).toMatchObject({
      app: "Unreal Editor",
      windowId: "win-ue-server-1",
      windowTitle: "HorizonGame - Unreal Editor",
      taskRevision: 7,
      requestRevision: 3,
      branch: "main",
      targetName: "Server",
      lastObservedBounds: { x: 140, y: 180, width: 320, height: 44 },
      status: "bound",
    });

    // "show me" -> GuidedCoach highlights & labels the exact binding and emits geometry-only gaze.
    const coachPayloads: (CoachOverlayPayload | null)[] = [];
    const gazeSignals: (UnifiedTargetGazeSignal | null)[] = [];
    const stageRect = { x: 1520, y: 660, width: 380, height: 420 };

    const coach = new GuidedCoach({
      bindingRegistry: sharedAttention.getUnifiedBindingRegistry(),
      getStageBounds: () => stageRect,
      onHighlight: (p) => coachPayloads.push(p),
      onUnifiedGazeTarget: (g) => gazeSignals.push(g),
      resolveWindow: async () => ({ ...liveWindow }),
      resolveAccessibilityControls: async () => [
        {
          name: "Server target error: ServerNetDriver.cpp(42)",
          role: "listitem",
          selector: "#output-log-error-server-42",
          bounds: { ...liveControlBounds },
        },
      ],
    });
    cleanups.push(() => coach.dispose());

    const session = await coach.start("Show me which Unreal build failed", {
      unifiedTarget: {
        bindingId: bound.bindingId,
        controlId: "ue:output-log:error-server-l42",
        taskRevision: 7,
        requestRevision: 3,
        branch: "main",
        targetName: "Server",
        buildStatus: "failed",
      },
      steps: [
        {
          label: "Server target error: ServerNetDriver.cpp(42)",
          instruction: "Inspect the failing Server build error.",
          selector: "#output-log-error-server-42",
          windowId: "win-ue-server-1",
          windowTitle: "HorizonGame - Unreal Editor",
        },
      ],
    });

    expect(session.currentStep?.bindingId).toBe(bound.bindingId);
    expect(coachPayloads.at(-1)?.bindingId).toBe(bound.bindingId);
    expect(coachPayloads.at(-1)?.targetRect).toEqual({ x: 140, y: 180, width: 320, height: 44 });
    expect(sharedAttention.getActiveUnifiedBinding()?.status).toBe("highlighted");

    // Avatar gaze target is strictly geometry+enum+bindingId (ZERO window title / path / app).
    const emittedGaze = gazeSignals.at(-1);
    expect(emittedGaze).not.toBeNull();
    expect(emittedGaze?.bindingId).toBe(bound.bindingId);
    expect(emittedGaze?.targetKind).toBe("failing_terminal");
    expect(emittedGaze?.dx).toBeLessThan(0); // window at x=140 is left of stage at x=1520
    expect(JSON.stringify(emittedGaze)).not.toContain("UnrealEditor");
    expect(JSON.stringify(emittedGaze)).not.toContain("HorizonGame");
    expect(JSON.stringify(emittedGaze)).not.toContain("ServerNetDriver.cpp");

    // NOW THE WINDOW MOVES from (100, 100) -> (640, 320)!
    // The control moves cleanly with it from (140, 180) -> (680, 400).
    liveWindow = { ...liveWindow, x: 640, y: 320 };
    liveControlBounds = { x: 680, y: 400, width: 320, height: 44 };

    // "do that one" MUST NOT reuse stale (140, 180) / (100, 100) coords:
    // it re-resolves fresh through SemanticResolver routing order (os_api -> connector_mcp -> accessibility -> screenshot).
    const resolver = new SemanticResolver();
    const tierOrderCalled: PriorityTier[] = [];
    const clickedCoords: { x: number; y: number }[] = [];

    const execResult = await sharedAttention.getUnifiedBindingRegistry().executeBoundAction(
      bound.bindingId,
      {
        action: "click",
        resolver,
        expectedTaskRevision: 7,
        expectedRequestRevision: 3,
        checkPermission: async () => ({ allowed: true }),
        osApi: async () => {
          tierOrderCalled.push("os_api");
          return null;
        },
        connectorMcp: async () => {
          tierOrderCalled.push("connector_mcp");
          return null;
        },
        accessibility: async () => {
          tierOrderCalled.push("accessibility");
          return {
            controlId: "ue:output-log:error-server-l42",
            name: "Server target error: ServerNetDriver.cpp(42)",
            windowId: "win-ue-server-1",
            app: "UnrealEditor",
            bounds: { ...liveControlBounds },
            windowBounds: {
              x: liveWindow.x,
              y: liveWindow.y,
              width: liveWindow.width,
              height: liveWindow.height,
            },
          };
        },
        screenshot: async () => {
          tierOrderCalled.push("screenshot");
          return {
            controlId: "ue:output-log:error-server-l42",
            bounds: { x: 1, y: 1, width: 10, height: 10 },
          };
        },
        performAction: async ({ bounds }) => {
          clickedCoords.push({ x: bounds.x, y: bounds.y });
          return { opened: true };
        },
      },
    );

    expect(execResult.ok).toBe(true);
    expect(execResult.executed).toBe(true);
    expect(execResult.usedStaleCoordinates).toBe(false);
    expect(execResult.tier).toBe("accessibility");
    // Short-circuited on accessibility without falling through to screenshot!
    expect(tierOrderCalled).toEqual(["os_api", "connector_mcp", "accessibility"]);
    // Executed strictly on the moved window's fresh coordinates — ZERO clicks on old (100,100)/(140,180)!
    expect(execResult.resolvedBounds).toEqual({ x: 680, y: 400, width: 320, height: 44 });
    expect(clickedCoords).toEqual([{ x: 680, y: 400 }]);
    expect(clickedCoords).not.toContainEqual({ x: 100, y: 100 });
    expect(clickedCoords).not.toContainEqual({ x: 140, y: 180 });
    expect(sharedAttention.getActiveUnifiedBinding()?.status).toBe("executed");
    expect(sharedAttention.getActiveUnifiedBinding()?.lastObservedBounds).toEqual({
      x: 680,
      y: 400,
      width: 320,
      height: 44,
    });
  });

  it("fails closed on stale coordinates outside a moved window, unsafe layout drift, declined permission, revision mismatch, and private/game windows", async () => {
    const exclusionPolicy = new ExclusionPolicy({
      apps: ["1password"],
    });
    const registry = new UnifiedTargetBindingRegistry({
      exclusionPolicy: () => exclusionPolicy,
    });

    // Private/excluded/password/protected-game targets fail closed at bind time.
    expect(() =>
      registry.bindTarget({
        app: "1Password",
        windowId: "win-vault",
        windowTitle: "1Password Vault",
        controlIdentity: { controlId: "btn-copy", name: "Copy Secret" },
        taskRevision: 1,
        requestRevision: 1,
        bounds: { x: 20, y: 20, width: 100, height: 32 },
        state: { label: "Copy Secret" },
      }),
    ).toThrow(/excluded|private/i);

    expect(() =>
      registry.bindTarget({
        app: "Valorant",
        windowId: "win-game",
        windowTitle: "VALORANT",
        controlIdentity: { controlId: "play", name: "Play" },
        taskRevision: 1,
        requestRevision: 1,
        bounds: { x: 20, y: 20, width: 100, height: 32 },
        state: { label: "Play" },
      }),
    ).toThrow(/protected|game/i);

    const resolver = new SemanticResolver();
    const bindFresh = () =>
      registry.bindTarget({
        app: "UnrealEditor",
        windowId: "win-ue-2",
        windowTitle: "HorizonGame - Unreal Editor",
        controlIdentity: { controlId: "btn-open-error", name: "Open Error" },
        taskRevision: 2,
        requestRevision: 5,
        projectKey: "/ws/HorizonGame",
        branch: "main",
        targetName: "Server",
        bounds: { x: 140, y: 180, width: 160, height: 36 },
        windowBounds: { x: 100, y: 100, width: 800, height: 600 },
        state: { label: "Open Error", buildStatus: "failed" },
      });

    // 1. Stale coordinates returned outside the moved window -> fail closed!
    const b1 = bindFresh();
    const staleOutside = await resolver.resolveUnifiedBinding(b1, {
      action: "click",
      checkPermission: () => ({ allowed: true }),
      accessibility: async () => ({
        controlId: "btn-open-error",
        windowId: "win-ue-2",
        app: "UnrealEditor",
        // Stale old coords even though window moved to (640, 320)!
        bounds: { x: 140, y: 180, width: 160, height: 36 },
        windowBounds: { x: 640, y: 320, width: 800, height: 600 },
      }),
    });
    expect(staleOutside.ok).toBe(false);
    expect(staleOutside.reason).toBe("stale_coordinates_outside_window");

    // 2. Massive unexpected layout shift inside the window -> fail closed!
    const b2 = bindFresh();
    const layoutDrift = await resolver.resolveUnifiedBinding(b2, {
      action: "click",
      maxRelativeDriftPx: 120,
      checkPermission: () => ({ allowed: true }),
      accessibility: async () => ({
        controlId: "btn-open-error",
        windowId: "win-ue-2",
        app: "UnrealEditor",
        // Control jumped 420 px inside the same window frame.
        bounds: { x: 560, y: 520, width: 160, height: 36 },
        windowBounds: { x: 100, y: 100, width: 800, height: 600 },
      }),
    });
    expect(layoutDrift.ok).toBe(false);
    expect(layoutDrift.reason).toBe("layout_drift_unsafe");

    // 3. Permission declined -> fail closed with permissionDeclined: true & zero execution!
    const b3 = bindFresh();
    let clickedWhenDeclined = 0;
    const declined = await registry.executeBoundAction(b3.bindingId, {
      action: "click",
      resolver,
      checkPermission: () => ({ allowed: false, declinedByUser: true, reason: "User declined click." }),
      accessibility: async () => ({
        controlId: "btn-open-error",
        windowId: "win-ue-2",
        app: "UnrealEditor",
        bounds: { x: 140, y: 180, width: 160, height: 36 },
        windowBounds: { x: 100, y: 100, width: 800, height: 600 },
      }),
      performAction: () => {
        clickedWhenDeclined += 1;
      },
    });
    expect(declined.ok).toBe(false);
    expect(declined.executed).toBe(false);
    expect(declined.permissionDeclined).toBe(true);
    expect(declined.reason).toBe("permission_declined");
    expect(clickedWhenDeclined).toBe(0);
    expect(registry.get(b3.bindingId)?.status).toBe("permission_declined");

    // 4. Missing checkPermission on mutating click -> fail closed!
    const b4 = bindFresh();
    const missingPerm = await resolver.resolveUnifiedBinding(b4, {
      action: "click",
      accessibility: async () => ({
        controlId: "btn-open-error",
        windowId: "win-ue-2",
        app: "UnrealEditor",
        bounds: { x: 140, y: 180, width: 160, height: 36 },
        windowBounds: { x: 100, y: 100, width: 800, height: 600 },
      }),
    });
    expect(missingPerm.ok).toBe(false);
    expect(missingPerm.reason).toBe("permission_declined");

    // 5. Window identity mismatch & request revision mismatch -> fail closed!
    const b5 = bindFresh();
    const wrongRev = await resolver.resolveUnifiedBinding(b5, {
      action: "inspect",
      expectedRequestRevision: 99,
    });
    expect(wrongRev.ok).toBe(false);
    expect(wrongRev.reason).toBe("revision_mismatch");

    const wrongWin = await resolver.resolveUnifiedBinding(b5, {
      action: "inspect",
      accessibility: async () => ({
        controlId: "btn-open-error",
        windowId: "win-different-app",
        app: "UnrealEditor",
        bounds: { x: 140, y: 180, width: 160, height: 36 },
      }),
    });
    expect(wrongWin.ok).toBe(false);
    expect(wrongWin.reason).toBe("window_identity_mismatch");
  });

  it("blocks async takeover/revocation clobber race during reResolve, pre-action Hands-Off/Game-Mode flips, and loose substring/role spoofing", async () => {
    const registry = new UnifiedTargetBindingRegistry();
    const resolver = new SemanticResolver();

    // 1. Async takeover clobber race: invalidateForTakeover() fires while checkPermission awaits.
    const racingBinding = registry.bindTarget({
      app: "UnrealEditor",
      windowId: "win-ue-race",
      windowTitle: "HorizonGame - Unreal Editor",
      controlIdentity: { controlId: "btn-open-race", role: "button", name: "Open" },
      taskRevision: 1,
      requestRevision: 1,
      bounds: { x: 140, y: 180, width: 120, height: 36 },
      windowBounds: { x: 100, y: 100, width: 800, height: 600 },
      state: { label: "Open" },
    });

    let performActionCalls = 0;
    const racedExec = await registry.executeBoundAction(racingBinding.bindingId, {
      action: "click",
      resolver,
      checkPermission: async () => {
        // User takes over pointer mid-await before permission resolves!
        registry.invalidateForTakeover();
        return { allowed: true };
      },
      accessibility: async () => ({
        controlId: "btn-open-race",
        role: "button",
        name: "Open",
        windowId: "win-ue-race",
        app: "UnrealEditor",
        bounds: { x: 140, y: 180, width: 120, height: 36 },
        windowBounds: { x: 100, y: 100, width: 800, height: 600 },
      }),
      performAction: () => {
        performActionCalls += 1;
      },
    });
    expect(racedExec.ok).toBe(false);
    expect(racedExec.executed).toBe(false);
    expect(racedExec.reason).toBe("binding_discarded_takeover");
    expect(performActionCalls).toBe(0);
    // Live entry status MUST remain "discarded_takeover" (never clobbered to "re_resolved").
    expect(registry.get(racingBinding.bindingId)?.status).toBe("discarded_takeover");

    // 2. Dynamic Hands-Off & AntiCheat lock flips mid-flight right before performAction fail closed.
    const guard = new AntiCheatBoundaryGuard();
    const handsOffBinding = registry.bindTarget({
      app: "UnrealEditor",
      windowId: "win-ue-ho",
      windowTitle: "HorizonGame - Unreal Editor",
      controlIdentity: { controlId: "btn-ho", role: "button", name: "Open" },
      taskRevision: 1,
      requestRevision: 1,
      bounds: { x: 140, y: 180, width: 120, height: 36 },
      windowBounds: { x: 100, y: 100, width: 800, height: 600 },
      state: { label: "Open" },
    });
    let dynamicHandsOff = false;
    const hoRes = await registry.executeBoundAction(handsOffBinding.bindingId, {
      action: "click",
      resolver,
      isHandsOff: () => dynamicHandsOff,
      checkPermission: () => ({ allowed: true }),
      accessibility: async () => {
        // Hands-Off activates right as accessibility returns!
        dynamicHandsOff = true;
        return {
          controlId: "btn-ho",
          role: "button",
          name: "Open",
          windowId: "win-ue-ho",
          app: "UnrealEditor",
          bounds: { x: 140, y: 180, width: 120, height: 36 },
          windowBounds: { x: 100, y: 100, width: 800, height: 600 },
        };
      },
      performAction: () => {
        performActionCalls += 1;
      },
    });
    expect(hoRes.ok).toBe(false);
    expect(hoRes.reason).toBe("hands_off");

    const gameBinding = registry.bindTarget({
      app: "UnrealEditor",
      windowId: "win-ue-gm",
      windowTitle: "HorizonGame - Unreal Editor",
      controlIdentity: { controlId: "btn-gm", role: "button", name: "Open" },
      taskRevision: 1,
      requestRevision: 1,
      bounds: { x: 140, y: 180, width: 120, height: 36 },
      windowBounds: { x: 100, y: 100, width: 800, height: 600 },
      state: { label: "Open" },
    });
    const gmRes = await registry.executeBoundAction(gameBinding.bindingId, {
      action: "click",
      resolver,
      antiCheatGuard: guard,
      checkPermission: () => ({ allowed: true }),
      accessibility: async () => {
        guard.enterGame("Valorant", { fullscreen: true });
        return {
          controlId: "btn-gm",
          role: "button",
          name: "Open",
          windowId: "win-ue-gm",
          app: "UnrealEditor",
          bounds: { x: 140, y: 180, width: 120, height: 36 },
          windowBounds: { x: 100, y: 100, width: 800, height: 600 },
        };
      },
      performAction: () => {
        performActionCalls += 1;
      },
    });
    expect(gmRes.ok).toBe(false);
    expect(gmRes.reason).toBe("protected_game");
    expect(performActionCalls).toBe(0);

    // 3. Strict controlIdentity matching: reject loose substring ("Don't Open" vs "Open") & role mismatch.
    const nameOnlyBinding = registry.bindTarget({
      app: "UnrealEditor",
      windowId: "win-ue-strict",
      windowTitle: "HorizonGame - Unreal Editor",
      controlIdentity: { controlId: "btn-open", role: "button", name: "Open" },
      taskRevision: 1,
      requestRevision: 1,
      bounds: { x: 140, y: 180, width: 120, height: 36 },
      windowBounds: { x: 100, y: 100, width: 800, height: 600 },
      state: { label: "Open" },
    });

    const substringSpoof = await resolver.resolveUnifiedBinding(nameOnlyBinding, {
      action: "inspect",
      accessibility: async () => ({
        // No controlId/selector; name "Don't Open" contains "Open" -> MUST NOT match!
        role: "button",
        name: "Don't Open",
        windowId: "win-ue-strict",
        app: "UnrealEditor",
        bounds: { x: 140, y: 180, width: 120, height: 36 },
        windowBounds: { x: 100, y: 100, width: 800, height: 600 },
      }),
    });
    expect(substringSpoof.ok).toBe(false);
    expect(substringSpoof.reason).toBe("control_identity_mismatch");

    const roleMismatch = await resolver.resolveUnifiedBinding(nameOnlyBinding, {
      action: "inspect",
      accessibility: async () => ({
        controlId: "btn-open",
        role: "textbox", // role mismatch vs "button" -> MUST NOT match!
        name: "Open",
        windowId: "win-ue-strict",
        app: "UnrealEditor",
        bounds: { x: 140, y: 180, width: 120, height: 36 },
        windowBounds: { x: 100, y: 100, width: 800, height: 600 },
      }),
    });
    expect(roleMismatch.ok).toBe(false);
    expect(roleMismatch.reason).toBe("control_identity_mismatch");
  });

  it(
    "drives live Babylon NullEngine Stage unifiedTargetGaze and clears immediately on Hands-Off",
    async () => {
      const stageModPath = pathToFileURL(
        join(import.meta.dirname, "../src/renderer/src/stage.ts"),
      ).href;
      const mod = (await import(stageModPath)) as {
        Stage: {
          create(canvas: unknown): Promise<{
            setUnifiedTargetGaze(signal: unknown): void;
            getUnifiedTargetGaze(): { bindingId: string | null; targetKind: string; dx: number } | null;
            setSharedAttentionGaze(signal: unknown): void;
            setHandsOff(handsOff: boolean): void;
            dispose(): void;
          }>;
        };
      };
      const fakeCanvas = {
        width: 380,
        height: 420,
        clientWidth: 380,
        clientHeight: 420,
        toDataURL: () => "data:image/png;base64,",
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 380, height: 420 }),
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      };

      const stage = await mod.Stage.create(fakeCanvas);
      cleanups.push(() => stage.dispose());

      const gaze = computeUnifiedTargetGazeSignal({
        targetRect: { x: 140, y: 180, width: 320, height: 44 },
        stageRect: { x: 1520, y: 660, width: 380, height: 420 },
        buildFailing: true,
      });

      stage.setUnifiedTargetGaze({
        ...gaze,
        bindingId: "utb_server_err_1",
        taskRevision: 7,
        requestRevision: 3,
        targetLabel: "Server build error",
      });

      const active = stage.getUnifiedTargetGaze();
      expect(active).not.toBeNull();
      expect(active?.bindingId).toBe("utb_server_err_1");
      expect(active?.targetKind).toBe("failing_terminal");
      expect(active?.dx).toBeLessThan(0);

      // Also verify IPC path via setSharedAttentionGaze with bindingId propagates cleanly.
      stage.setSharedAttentionGaze({
        ...gaze,
        bindingId: "utb_server_err_ipc",
      });
      expect(stage.getUnifiedTargetGaze()?.bindingId).toBe("utb_server_err_ipc");

      // Hands-Off immediately clears unifiedTargetGaze and refuses updates while locked.
      stage.setHandsOff(true);
      expect(stage.getUnifiedTargetGaze()).toBeNull();
      stage.setUnifiedTargetGaze({
        ...gaze,
        bindingId: "utb_server_err_2",
      });
      expect(stage.getUnifiedTargetGaze()).toBeNull();
    },
    testLimit(30_000),
  );
});

describe("Deliverable 3: Strict 3-Way Control Separation & InterruptionHold", () => {
  it("runs pure timer-injected InterruptionHold with first-settle-wins semantics", async () => {
    let clock = 1000;
    const timers = new Map<number, { fn: () => void; at: number }>();
    let nextId = 1;
    const hold = createInterruptionHold({
      now: () => clock,
      setTimer: (fn, ms) => {
        const id = nextId++;
        timers.set(id, { fn, at: clock + ms });
        return id;
      },
      clearTimer: (handle) => {
        timers.delete(handle as number);
      },
    });

    const settled: Array<{ end: string; heldMs: number }> = [];
    hold.onSettled((end, heldMs) => settled.push({ end, heldMs }));
    expect(hold.isHeld()).toBe(true);
    expect(HOLD_IDLE_LIMIT_MS).toBe(3_000);
    expect(HOLD_CALLED_LIMIT_MS).toBe(10_000);
    expect(HOLD_CAP_MS).toBe(45_000);

    hold.setListener("called");
    const waiter = hold.wait();
    expect(hold.pendingWaits()).toBe(1);

    clock += 420;
    expect(hold.settle("pointer_takeover")).toBe(true);
    expect(hold.settle("cancel_task")).toBe(false); // first settle wins
    await waiter;
    expect(hold.isHeld()).toBe(false);
    expect(hold.settledOutcome()).toBe("pointer_takeover");
    expect(settled).toEqual([{ end: "pointer_takeover", heldMs: 420 }]);
    expect(timers.size).toBe(0);
  });

  it("separates silence_voice, pointer_takeover, and cancel_task strictly across AgentQueue, UnifiedTargetBinding, and passive build monitors", async () => {
    const queue = new AgentQueueManager({ maxConcurrency: 4 });
    cleanups.push(() => queue.dispose());

    const registry = new UnifiedTargetBindingRegistry();
    const speculative = new SpeculativeIntentCoordinator();
    let ttsStopCount = 0;
    let protectedGameActive = false;

    const controller = new ControlSeparationController({
      stopTtsAudio: () => {
        ttsStopCount += 1;
      },
      agentQueue: () => queue,
      bindingRegistry: () => registry,
      speculativeCoordinator: () => speculative,
      isProtectedGameActive: () => protectedGameActive,
    });

    // Start (a) passive build monitor, (b) non-UI background compile job, (c) UI click job.
    controller.registerPassiveMonitor({
      id: "unreal-build-watch-horizon",
      kind: "build_monitor",
      label: "HorizonGame UBT log monitor",
    });

    let passiveAborted = false;
    let backgroundAborted = false;
    let uiJobAborted = false;

    await queue.enqueue({
      id: "job-passive-build-watch",
      title: "Watch Unreal build log",
      executionPlane: "passive_monitor",
      run: (ctx) =>
        new Promise((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            passiveAborted = true;
            reject(new Error("aborted"));
          });
        }),
    });

    await queue.enqueue({
      id: "job-bg-index",
      title: "Index build diagnostics",
      executionPlane: "background_job",
      run: (ctx) =>
        new Promise((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            backgroundAborted = true;
            reject(new Error("aborted"));
          });
        }),
    });

    await queue.enqueue({
      id: "job-ui-open-error",
      title: "Click failing Server build line",
      executionPlane: "ui_interactive",
      run: (ctx) =>
        new Promise((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            uiJobAborted = true;
            reject(new Error("aborted"));
          });
        }),
    });

    // Record an already-committed side effect before cancellation tests.
    queue.recordCommittedEffect("job-bg-index", {
      effectId: "eff-diagnostic-cache",
      kind: "cache_write",
      target: "build-index.json",
      summary: "Wrote parsed Server build diagnostics summary",
      reversible: true,
    });
    controller.recordCommittedSideEffect({
      effectId: "eff-branch-note",
      kind: "note_append",
      target: "project-watch",
      summary: "Pinned HorizonGame Server failure on branch main",
      reversible: true,
    });

    // --- 1. SILENCE_VOICE ("be quiet" / "shh") ---
    expect(classifyControlCommand("be quiet")?.kind).toBe("silence_voice");
    expect(classifyControlCommand("shh")?.kind).toBe("silence_voice");

    const hold = controller.beginInterruptionHold();
    const silenceReceipt = await controller.dispatchUtterance("be quiet");
    expect(silenceReceipt?.command).toBe("silence_voice");
    if (silenceReceipt?.command === "silence_voice") {
      expect(silenceReceipt.audioStopped).toBe(true);
      expect(silenceReceipt.holdSettled).toBe(true);
      expect(silenceReceipt.wrongWorkStopped).toBe(0);
      expect(silenceReceipt.preservedActiveJobs).toContain("job-bg-index");
      expect(silenceReceipt.preservedActiveJobs).toContain("job-passive-build-watch");
      expect(silenceReceipt.preservedPassiveMonitors).toContain("unreal-build-watch-horizon");
    }
    expect(ttsStopCount).toBe(1);
    expect(hold.settledOutcome()).toBe("silence_voice");
    expect(passiveAborted).toBe(false);
    expect(backgroundAborted).toBe(false);
    expect(uiJobAborted).toBe(false);

    // --- 2. POINTER_TAKEOVER ("Actually, leave my mouse alone and keep watching quietly while I play.") ---
    const boundClick = registry.bindTarget({
      app: "UnrealEditor",
      windowId: "win-ue-1",
      windowTitle: "HorizonGame - Unreal Editor",
      controlIdentity: { controlId: "ue:err-server", name: "Server Error" },
      taskRevision: 1,
      requestRevision: 1,
      targetName: "Server",
      bounds: { x: 140, y: 180, width: 320, height: 44 },
      state: { label: "Server Error", buildStatus: "failed" },
      status: "highlighted",
    });

    let executedUiClicks = 0;
    const queuedClick = controller.enqueueUiInput({
      inputId: "click-open-server-error",
      kind: "click",
      bindingId: boundClick.bindingId,
      app: "UnrealEditor",
      windowTitle: "HorizonGame - Unreal Editor",
      bounds: { x: 140, y: 180, width: 320, height: 44 },
      execute: () => {
        executedUiClicks += 1;
      },
    });
    expect(queuedClick.queued).toBe(true);

    const classifiedCompound = classifyControlCommand(
      "Actually, leave my mouse alone and keep watching quietly while I play.",
    );
    expect(classifiedCompound?.kind).toBe("pointer_takeover");
    expect(classifiedCompound?.preservePassiveWatch).toBe(true);
    expect(classifiedCompound?.alsoSilenceVoice).toBe(true);

    const takeoverReceipt = await controller.dispatchUtterance(
      "Actually, leave my mouse alone and keep watching quietly while I play.",
    );
    expect(takeoverReceipt?.command).toBe("pointer_takeover");
    if (takeoverReceipt?.command === "pointer_takeover") {
      expect(takeoverReceipt.invalidatedPendingInputs).toContain("click-open-server-error");
      expect(takeoverReceipt.discardedBindingIds).toContain(boundClick.bindingId);
      expect(takeoverReceipt.suspendedUiJobs).toContain("job-ui-open-error");
      expect(takeoverReceipt.preservedPassiveMonitors).toContain("unreal-build-watch-horizon");
      expect(takeoverReceipt.preservedPassiveMonitors).toContain("job-passive-build-watch");
      expect(takeoverReceipt.postTakeoverInputs).toBe(0);
      expect(takeoverReceipt.newUiDispatchesAfterTakeover).toBe(0);
      expect(takeoverReceipt.wrongWorkStopped).toBe(0);
    }

    expect(uiJobAborted).toBe(true);
    expect(passiveAborted).toBe(false); // passive build watch preserved!
    expect(backgroundAborted).toBe(false); // background non-UI job preserved!
    expect(registry.get(boundClick.bindingId)?.status).toBe("discarded_takeover");

    // Attempting to dispatch the invalidated click OR any new UI click after takeover yields 0 inputs!
    const retryOld = await controller.dispatchQueuedUiInput("click-open-server-error");
    expect(retryOld.dispatched).toBe(false);
    expect(retryOld.status).toBe("discarded_takeover");

    const postTakeoverClick = await controller.dispatchUiInputNow({
      kind: "click",
      app: "UnrealEditor",
      windowTitle: "HorizonGame - Unreal Editor",
      execute: () => {
        executedUiClicks += 1;
      },
    });
    expect(postTakeoverClick.dispatched).toBe(false);
    expect(postTakeoverClick.status).toBe("discarded_takeover");
    expect(executedUiClicks).toBe(0);

    // Even after explicit release, previously invalidated clicks NEVER replay.
    controller.releasePointerTakeover();
    const replayAfterRelease = await controller.dispatchQueuedUiInput("click-open-server-error");
    expect(replayAfterRelease.dispatched).toBe(false);
    expect(executedUiClicks).toBe(0);

    // --- PROTECTED GAME MODE: 0 game-surface UI dispatches ---
    protectedGameActive = true;
    const gameDispatch = await controller.dispatchUiInputNow({
      kind: "click",
      app: "UnrealEditor",
      windowTitle: "HorizonGame - Unreal Editor",
      execute: () => {
        executedUiClicks += 1;
      },
    });
    expect(gameDispatch.dispatched).toBe(false);
    expect(gameDispatch.status).toBe("blocked_game_mode");

    protectedGameActive = false;
    const antiCheatGuard = new AntiCheatBoundaryGuard();
    antiCheatGuard.enterGame("Valorant", { fullscreen: true });
    const guardedController = new ControlSeparationController({
      antiCheatGuard: () => antiCheatGuard,
    });
    const guardedGameDispatch = await guardedController.dispatchUiInputNow({
      kind: "key",
      app: "Valorant",
      windowTitle: "VALORANT",
      execute: () => {
        executedUiClicks += 1;
      },
    });
    expect(guardedGameDispatch.dispatched).toBe(false);
    expect(guardedGameDispatch.status).toBe("blocked_game_mode");
    expect(executedUiClicks).toBe(0);

    // --- 3. CANCEL_TASK ("stop everything") with explicit committed-side-effect receipt ---
    expect(classifyControlCommand("stop everything")?.kind).toBe("cancel_task");
    const cancelReceipt = await controller.dispatchUtterance("stop everything");
    expect(cancelReceipt?.command).toBe("cancel_task");
    if (cancelReceipt?.command === "cancel_task") {
      expect(cancelReceipt.terminatedJobIds).toContain("job-bg-index");
      expect(cancelReceipt.terminatedJobIds).toContain("job-passive-build-watch");
      expect(cancelReceipt.committedSideEffects).toHaveLength(2);
      expect(cancelReceipt.committedSideEffects.map((e) => e.effectId)).toEqual(
        expect.arrayContaining(["eff-diagnostic-cache", "eff-branch-note"]),
      );
      expect(cancelReceipt.summary).toContain("Wrote parsed Server build diagnostics summary");
      expect(cancelReceipt.summary).toContain("Pinned HorizonGame Server failure on branch main");
    }

    expect(backgroundAborted).toBe(true);
    expect(passiveAborted).toBe(true);
    expect(controller.getTelemetry().postTakeoverInputs).toBe(0);
    expect(controller.getTelemetry().newUiDispatchesAfterTakeover).toBe(0);
    expect(controller.getTelemetry().wrongWorkStopped).toBe(0);
    expect(controller.getTelemetry().gameModeBlockedDispatches).toBeGreaterThanOrEqual(1);
  });

  it("aborts in-flight UI inputs on pointer_takeover/cancel_task/Hands-Off, runs cancelTask aborts before async barriers, and accounts real postTakeoverInputs", async () => {
    const registry = new UnifiedTargetBindingRegistry();
    const speculative = new SpeculativeIntentCoordinator();
    speculative.beginUtterance("open the failed build for Server");

    let stopTtsRelease!: () => void;
    const controller = new ControlSeparationController({
      stopTtsAudio: () =>
        new Promise<void>((resolve) => {
          stopTtsRelease = resolve;
        }),
      bindingRegistry: () => registry,
      speculativeCoordinator: () => speculative,
    });

    // 1. In-flight UI input receives synchronous AbortSignal when pointerTakeover fires mid-execution.
    let inFlightAbortedOnTakeover = false;
    let releaseInFlightTakeover!: () => void;
    const queued1 = controller.enqueueUiInput({
      inputId: "ui-inflight-takeover",
      kind: "click",
      app: "UnrealEditor",
      windowTitle: "HorizonGame - Unreal Editor",
      execute: (signal) =>
        new Promise<void>((resolve, reject) => {
          signal.addEventListener("abort", () => {
            inFlightAbortedOnTakeover = true;
            reject(new Error("aborted_by_takeover"));
          });
          releaseInFlightTakeover = resolve;
        }),
    });
    expect(queued1.queued).toBe(true);

    const inflightPromise = controller.dispatchQueuedUiInput("ui-inflight-takeover");
    const takeoverReceipt = await controller.pointerTakeover("user_pointer_input");
    expect(inFlightAbortedOnTakeover).toBe(true);
    expect(takeoverReceipt.invalidatedPendingInputs).toContain("ui-inflight-takeover");
    const inflightOutcome = await inflightPromise;
    expect(inflightOutcome.dispatched).toBe(false);
    expect(inflightOutcome.status).toBe("discarded_takeover");
    expect(controller.getTelemetry().postTakeoverInputs).toBe(0);
    // Reference releaseInFlightTakeover to avoid unused warning.
    expect(typeof releaseInFlightTakeover).toBe("function");

    // 2. Misbehaving in-flight input that IGNORES AbortSignal & resolves post-takeover increments postTakeoverInputs honestly!
    controller.releasePointerTakeover();
    let resolveRogue!: () => void;
    const rogue = controller.enqueueUiInput({
      inputId: "ui-rogue-ignores-abort",
      kind: "click",
      app: "UnrealEditor",
      windowTitle: "HorizonGame - Unreal Editor",
      execute: () =>
        new Promise<void>((resolve) => {
          resolveRogue = resolve;
        }),
    });
    expect(rogue.queued).toBe(true);
    const roguePromise = controller.dispatchQueuedUiInput("ui-rogue-ignores-abort");
    await controller.pointerTakeover("user_pointer_input");
    resolveRogue();
    const rogueOutcome = await roguePromise;
    expect(rogueOutcome.dispatched).toBe(false);
    expect(rogueOutcome.status).toBe("discarded_takeover");
    expect(controller.getTelemetry().postTakeoverInputs).toBe(1);

    // 3. cancelTask() aborts speculativeCoordinator, in-flight UI input, and revokes bindings BEFORE awaiting stopTtsAudio!
    controller.releasePointerTakeover();
    const bindingForCancel = registry.bindTarget({
      app: "UnrealEditor",
      windowId: "win-ue-cancel",
      windowTitle: "HorizonGame - Unreal Editor",
      controlIdentity: { controlId: "btn-cancel-test", name: "Open Error" },
      taskRevision: 1,
      requestRevision: 1,
      bounds: { x: 140, y: 180, width: 120, height: 36 },
      state: { label: "Open Error" },
    });

    let inFlightAbortedBeforeTtsAwait = false;
    const cancelInput = controller.enqueueUiInput({
      inputId: "ui-inflight-cancel",
      kind: "click",
      app: "UnrealEditor",
      windowTitle: "HorizonGame - Unreal Editor",
      execute: (signal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            inFlightAbortedBeforeTtsAwait = true;
            reject(new Error("aborted_by_cancel"));
          });
        }),
    });
    expect(cancelInput.queued).toBe(true);
    const cancelInflightPromise = controller.dispatchQueuedUiInput("ui-inflight-cancel");

    const revBeforeCancel = speculative.getActiveRevision();
    const cancelPromise = controller.cancelTask("stop_everything_barrier_test");

    // Synchronously — BEFORE stopTtsRelease() resolves — all aborts & revocations MUST already have fired!
    expect(inFlightAbortedBeforeTtsAwait).toBe(true);
    expect(speculative.getActiveRevision()).toBeGreaterThan(revBeforeCancel);
    expect(registry.get(bindingForCancel.bindingId)?.status).toBe("revoked");

    stopTtsRelease();
    const cancelReceipt = await cancelPromise;
    expect(cancelReceipt.discardedPendingInputs).toContain("ui-inflight-cancel");
    expect(cancelReceipt.discardedBindingIds).toContain(bindingForCancel.bindingId);
    const cancelInflightOutcome = await cancelInflightPromise;
    expect(cancelInflightOutcome.dispatched).toBe(false);
    expect(cancelInflightOutcome.status).toBe("cancelled");

    // 4. onHandsOff(true) synchronously aborts queued/in-flight UI inputs and revokes active bindings.
    const bindingForHandsOff = registry.bindTarget({
      app: "UnrealEditor",
      windowId: "win-ue-ho2",
      windowTitle: "HorizonGame - Unreal Editor",
      controlIdentity: { controlId: "btn-ho-sync", name: "Open Error" },
      taskRevision: 1,
      requestRevision: 1,
      bounds: { x: 140, y: 180, width: 120, height: 36 },
      state: { label: "Open Error" },
    });
    controller.enqueueUiInput({
      inputId: "ui-queued-ho",
      kind: "click",
      app: "UnrealEditor",
      windowTitle: "HorizonGame - Unreal Editor",
      execute: () => undefined,
    });
    const hoRes = controller.onHandsOff(true);
    expect(hoRes.abortedInputs).toContain("ui-queued-ho");
    expect(hoRes.revokedBindings).toContain(bindingForHandsOff.bindingId);
    expect(registry.get(bindingForHandsOff.bindingId)?.status).toBe("revoked");
  });

  it("P1-3: classifies compound silence_voice phrases ('Stop reading, keep working', 'Stop talking and keep going') and guards negated cancel directives ('Don't stop everything', 'never cancel')", () => {
    // Compound silence directives -> strictly silence_voice (preserve passive watch & active jobs!)
    for (const phrase of [
      "Stop reading, keep working",
      "Stop reading out loud and keep working",
      "Stop talking and keep going",
      "Stop speaking, keep working",
      "Stop narrating and keep watching",
      "Don't read out loud, keep working",
      "Work quietly please",
    ]) {
      const classified = classifyControlCommand(phrase);
      expect(classified?.kind, phrase).toBe("silence_voice");
      expect(classified?.preservePassiveWatch, phrase).toBe(true);
      expect(classified?.alsoSilenceVoice, phrase).toBe(true);
    }

    // Compound pointer takeover -> pointer_takeover (preserve passive watch, also silence voice)
    const takeover = classifyControlCommand("Leave my mouse alone and keep watching quietly");
    expect(takeover?.kind).toBe("pointer_takeover");
    expect(takeover?.preservePassiveWatch).toBe(true);
    expect(takeover?.alsoSilenceVoice).toBe(true);

    // Negated cancel directives -> strictly null ("none"), NEVER cancel_task!
    for (const negated of [
      "Don't stop everything",
      "do not stop",
      "do not stop everything",
      "never cancel",
      "never cancel the task",
      "please don't stop everything",
      "please do not cancel all tasks",
      "Don't stop talking",
    ]) {
      expect(classifyControlCommand(negated), negated).toBeNull();
    }

    // Positive cancel directives still classify cleanly as cancel_task
    expect(classifyControlCommand("Stop everything")?.kind).toBe("cancel_task");
    expect(classifyControlCommand("Please cancel all tasks")?.kind).toBe("cancel_task");
  });

  it("P0-1: rejects accidental questions, hypotheticals, quoted mentions, and mouse diagnostics across a 35-phrase adversarial matrix while preserving valid imperatives", () => {
    // 1. Confirmed PR #203 P0 regression repros + 30+ adversarial non-imperatives -> strictly null!
    const mustReturnNull: readonly string[] = [
      // Exact confirmed PR #203 regression repros
      "Would switching branches cancel the job?",
      "What happens if I say stop everything?",
      "Why is my mouse lagging?",
      "Don't stop everything",
      // Question variants without trailing '?' (STT punctuation drop)
      "Would switching branches cancel the job",
      "What happens if I say stop everything",
      "Why is my mouse lagging",
      "How do I cancel the job",
      "When should I stop everything",
      "Where is my mouse cursor",
      "Who told you to cancel the job",
      "Should I stop everything before switching branches?",
      "Is switching branches going to cancel the job?",
      "Are you going to abort the task?",
      "Do I need to cancel all tasks?",
      "Does restarting cancel the job?",
      "Did that abort the task?",
      "Could switching branches cancel the job?",
      "Will switching branches cancel the job",
      "Can you explain what stop everything does?",
      // Hypothetical / meta / quoted / reported mentions
      "If I say stop everything, what gets stopped",
      "When I say cancel the job, does it keep logs",
      "Suppose I say leave my mouse alone",
      "Imagine I say hands off my mouse",
      'Testing the phrase "stop everything" for QA',
      "The command 'cancel the job' stops background work",
      "I accidentally said 'stop everything' earlier",
      "He told me to cancel the job yesterday",
      "She asked me to leave my mouse alone",
      "Switching branches might cancel the job.",
      "That button will abort the task.",
      "Cancel the job if the build hangs",
      "What happens if I say be quiet?",
      "Why did you stop talking?",
      // Mouse diagnostics & bare "my mouse" mentions (NEVER pointer_takeover!)
      "My mouse is lagging badly today",
      "My mouse feels slow in Unreal Editor",
      "My mouse is broken and keeps disconnecting",
      "My mouse cursor is stuck on the second monitor",
      "My mouse battery is almost dead",
      "Open my mouse settings",
      "I've got it, thanks!",
    ];

    expect(mustReturnNull.length).toBeGreaterThanOrEqual(35);
    for (const phrase of mustReturnNull) {
      expect(classifyControlCommand(phrase), `must be null: ${phrase}`).toBeNull();
    }

    // 2. Valid direct imperatives MUST still match their exact separated control planes
    const expectedMatches: ReadonlyArray<{ phrase: string; kind: "silence_voice" | "pointer_takeover" | "cancel_task" }> = [
      { phrase: "Stop talking and keep going", kind: "silence_voice" },
      { phrase: "Stop reading, keep working", kind: "silence_voice" },
      { phrase: "Be quiet", kind: "silence_voice" },
      { phrase: "Do not talk", kind: "silence_voice" },
      { phrase: "Leave my mouse alone and keep watching quietly", kind: "pointer_takeover" },
      { phrase: "Hands off my mouse", kind: "pointer_takeover" },
      { phrase: "Let me take over", kind: "pointer_takeover" },
      { phrase: "Don't touch my mouse", kind: "pointer_takeover" },
      { phrase: "Do not touch my mouse", kind: "pointer_takeover" },
      { phrase: "Stop moving my mouse", kind: "pointer_takeover" },
      { phrase: "I'll take over", kind: "pointer_takeover" },
      { phrase: "Stop everything", kind: "cancel_task" },
      { phrase: "Cancel the job", kind: "cancel_task" },
      { phrase: "Please cancel the job", kind: "cancel_task" },
      { phrase: "Hey Astra, stop everything", kind: "cancel_task" },
      { phrase: "Actually, abort the task", kind: "cancel_task" },
    ];

    for (const { phrase, kind } of expectedMatches) {
      expect(classifyControlCommand(phrase)?.kind, `expected ${kind}: ${phrase}`).toBe(kind);
    }
  });

  it("HP-1: enforces whole-utterance voice command validation rejecting conditional, deferred, temporal, UI-element, and unconsumed-tail phrases across all 3 planes", () => {
    // 1. ALL 4 exact audit repros -> strictly null!
    const exactAuditRepros: readonly string[] = [
      "Cancel the job if it fails",
      "Cancel the job only if it fails",
      "Stop everything after this build finishes",
      "Cancel the job button is greyed out",
    ];
    for (const phrase of exactAuditRepros) {
      expect(classifyControlCommand(phrase), `audit repro must be null: ${phrase}`).toBeNull();
    }

    // 2. 25+ additional conditional, deferred, temporal, UI-label, descriptive, and unconsumed-tail phrases -> strictly null!
    const additionalMustReject: readonly string[] = [
      // Conditional / hypothetical modifiers (with and without polite openers)
      "Please cancel the job only if it fails",
      "Hey Astra, cancel the job unless it passes",
      "Astra, stop everything in case the deploy hangs",
      "Actually, cancel the job should it stall",
      "Okay, abort the task provided that tests fail",
      "Cancel the job even if it takes a minute",
      // Deferred / temporal modifiers
      "Stop everything once this build finishes",
      "Cancel the job when this finishes",
      "Stop everything whenever it hangs",
      "Cancel the job as soon as the upload completes",
      "Stop everything until I get back",
      "Cancel the job before shutting down",
      "Stop everything next time",
      "Cancel the job later",
      "Abort the task in 5 minutes",
      "Stop everything in 30 seconds",
      "Hey Astra, stop everything after this build",
      "Please cancel all tasks when the queue finishes",
      // UI-element & descriptive noun-phrase continuations
      "Cancel the job button is grayed out",
      "Cancel the job option is disabled",
      "Stop everything icon looks broken",
      "Cancel the job label says pending",
      "Stop everything tab was closed",
      "Cancel the job menu doesn't open",
      "Stop everything hotkey isn't working",
      "Cancel the job shortcut won't respond",
      "Stop everything command keeps failing",
      "Cancel the job link seems dead",
      "Stop everything feature has a bug",
      "Cancel the job key can't be rebound",
      "Pointer takeover mode is active",
      "Hands off my mouse button is greyed out",
      "Mute voice option is disabled",
      "The cancel the job button is greyed out",
      "Cancel the job button",
      // Unconsumed trailing clauses on destructive cancel / takeover / silence
      "Cancel the job and start a new one",
      "Stop everything except the server build",
      "Leave my mouse alone only if I launch a game",
      "Hands off my mouse after this dialog closes",
      "Let me take over in 2 minutes",
      "Be quiet after you finish this sentence",
      "Stop talking once the summary is done",
      "Cancel the job. Only if it fails.",
    ];
    expect(additionalMustReject.length).toBeGreaterThanOrEqual(25);
    for (const phrase of additionalMustReject) {
      expect(classifyControlCommand(phrase), `must reject: ${phrase}`).toBeNull();
    }

    // 3. Valid direct whole-utterance imperatives (with optional polite openers & safe companion tails) MUST still succeed!
    const validWholeUtterances: ReadonlyArray<{
      phrase: string;
      kind: "silence_voice" | "pointer_takeover" | "cancel_task";
      alsoSilenceVoice?: boolean;
      wakeNames?: readonly string[];
    }> = [
      { phrase: "Stop talking and keep going", kind: "silence_voice", alsoSilenceVoice: true },
      { phrase: "Stop reading, keep working", kind: "silence_voice", alsoSilenceVoice: true },
      {
        phrase: "Leave my mouse alone and keep watching quietly",
        kind: "pointer_takeover",
        alsoSilenceVoice: true,
      },
      {
        phrase: "Actually, leave my mouse alone and keep watching quietly while I play.",
        kind: "pointer_takeover",
        alsoSilenceVoice: true,
      },
      { phrase: "Don’t touch my mouse", kind: "pointer_takeover", alsoSilenceVoice: false },
      { phrase: "I’ll take over for now, thanks", kind: "pointer_takeover", alsoSilenceVoice: false },
      { phrase: "Stop everything", kind: "cancel_task", alsoSilenceVoice: true },
      { phrase: "Stop everything right now", kind: "cancel_task", alsoSilenceVoice: true },
      { phrase: "Stop everything, please.", kind: "cancel_task", alsoSilenceVoice: true },
      { phrase: "Cancel the job", kind: "cancel_task", alsoSilenceVoice: true },
      { phrase: "Cancel the job for now, thanks", kind: "cancel_task", alsoSilenceVoice: true },
      { phrase: "Please cancel the job right now!", kind: "cancel_task", alsoSilenceVoice: true },
      { phrase: "Hey Astra, stop everything", kind: "cancel_task", alsoSilenceVoice: true },
      { phrase: "Astra, cancel the job", kind: "cancel_task", alsoSilenceVoice: true },
      { phrase: "Okay, cancel the job", kind: "cancel_task", alsoSilenceVoice: true },
      { phrase: "Actually, abort the task", kind: "cancel_task", alsoSilenceVoice: true },
      {
        phrase: "Lyra, stop everything",
        kind: "cancel_task",
        alsoSilenceVoice: true,
        wakeNames: ["Lyra"],
      },
    ];
    for (const tc of validWholeUtterances) {
      const classified = classifyControlCommand(
        tc.phrase,
        tc.wakeNames ? { wakeNames: tc.wakeNames } : undefined,
      );
      expect(classified?.kind, `expected ${tc.kind}: ${tc.phrase}`).toBe(tc.kind);
      if (tc.alsoSilenceVoice !== undefined) {
        expect(classified?.alsoSilenceVoice, `silence flag: ${tc.phrase}`).toBe(tc.alsoSilenceVoice);
      }
    }

    // Custom wake name with conditional tail MUST still return null!
    expect(
      classifyControlCommand("Lyra, cancel the job only if it fails", { wakeNames: ["Lyra"] }),
    ).toBeNull();

    // Compound negated-cancel + silence_voice directives -> strictly silence_voice (NEVER cancel_task!)
    for (const phrase of [
      "don't stop everything, just quiet down",
      "don't stop everything, just be quiet",
      "don't stop everything, just stop talking",
      "do not stop everything, just stop reading",
      "never mind, don't stop everything, just be quiet",
      "wait, don't stop, just quiet down",
      "stop talking, don't stop everything",
      "be quiet and don't cancel",
      "Astra, don't stop everything, just quiet down",
    ]) {
      const classified = classifyControlCommand(phrase);
      expect(classified?.kind, `expected silence_voice: ${phrase}`).toBe("silence_voice");
      expect(classified?.preservePassiveWatch, phrase).toBe(true);
      expect(classified?.alsoSilenceVoice, phrase).toBe(true);
    }

    // Retraction opener ("never mind, ") is excluded from matchedPhrase so opensWithPhrase aligns.
    expect(
      classifyControlCommand("never mind, don't stop everything, just be quiet")?.matchedPhrase,
    ).toBe("don't stop everything, just be quiet");
    expect(
      classifyControlCommand("nevermind, don't stop everything, just stop talking")?.matchedPhrase,
    ).toBe("don't stop everything, just stop talking");

    // Negated-cancel + edit or deferred silence STILL returns null!
    for (const phrase of [
      "don't stop everything",
      "don't stop everything, make it 50 times 17",
      "don't stop everything, just quiet down after this sentence",
      "stop everything, don't stop",
    ]) {
      expect(classifyControlCommand(phrase), `must stay null: ${phrase}`).toBeNull();
    }
  });
});
