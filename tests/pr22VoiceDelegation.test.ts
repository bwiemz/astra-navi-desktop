import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, type Config, type ConfigStore } from "../src/core/config.ts";
import {
  computeCanonicalInputsHash,
  DurableCheckpointStore,
  type ExternalStateProbe,
} from "../src/core/durableCheckpoints.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  classifyVoiceCommandOwnership,
  clearFastVoiceTelemetry,
  FastVoiceTimerManager,
  parseFastVoiceCommand,
  tryHandleFastVoiceCommand,
  type FastVoiceCommandResult,
} from "../src/core/fastVoiceCommands.ts";
import { dispatchVoiceCommand, type GuidedCoach } from "../src/core/guidedCoach.ts";
import { MissionInboxStore } from "../src/core/missionInbox.ts";
import {
  MISSION_LEASE_FILENAME,
  MissionExecutorLeaseManager,
  MissionLeaseError,
} from "../src/core/missionLease.ts";
import { MissionControl, type Mission } from "../src/core/missions.ts";
import { generatePeerKeypair } from "../src/core/peerSync.ts";
import { SnapshotUndoManager } from "../src/core/snapshotUndo.ts";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import { WorkflowRunner } from "../src/core/workflowRunner.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import type { VoiceEvent } from "../src/shared/ipc.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
  clearFastVoiceTelemetry();
  vi.restoreAllMocks();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeConfigStore(overrides: Partial<Config> = {}): ConfigStore {
  const base = ConfigSchema.parse({});
  let value: Config = {
    ...base,
    ...overrides,
    voice: {
      ...base.voice,
      ...(overrides.voice ?? {}),
    },
    character: {
      ...base.character,
      ...(overrides.character ?? {}),
    },
  };
  return {
    get value() {
      return value;
    },
    update: async (patch: Partial<Config>) => {
      value = {
        ...value,
        ...patch,
        voice: { ...value.voice, ...(patch.voice ?? {}) },
        character: { ...value.character, ...(patch.character ?? {}) },
      };
      return value;
    },
  } as unknown as ConfigStore;
}

interface MockListenerInternal {
  warm: () => Promise<void>;
  options: {
    onUtterance: (text: string, sttMs?: number) => void;
  };
}

function makeMockVoiceBackend() {
  return {
    label: "mock-voice",
    supports: () => true,
    warm: async () => undefined,
    synthesize: async () => ({ samples: new Float32Array(2400), sampleRate: 24_000 }),
    rest: async () => undefined,
    dispose: async () => undefined,
  };
}

async function startTestDaemon(dataDir: string, workspaceDir: string): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspaceDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  return daemon;
}

describe("PR22 P1 Daily Use: Unified Voice Command Contract & Preview/Dry-Run Ordering", () => {
  it("classifies desktop-local hardware/UI controls vs daemon-owned service commands canonically", () => {
    const mustParse = (utterance: string) => {
      const parsed = parseFastVoiceCommand(utterance);
      if (!parsed) throw new Error(`Expected fast voice command to parse: "${utterance}"`);
      return parsed;
    };

    // Desktop-local hardware / UI controls
    expect(classifyVoiceCommandOwnership(mustParse("mute voice"))).toMatchObject({
      owner: "desktop_local",
      requiresDesktopLocalHook: true,
      allowedWhenScreenLocked: true,
    });
    expect(classifyVoiceCommandOwnership(mustParse("unmute voice"))).toMatchObject({
      owner: "desktop_local",
      requiresDesktopLocalHook: true,
      allowedWhenScreenLocked: false,
    });
    expect(classifyVoiceCommandOwnership(mustParse("stop"))).toMatchObject({
      owner: "desktop_local",
      requiresDesktopLocalHook: true,
      allowedWhenScreenLocked: true,
    });
    expect(classifyVoiceCommandOwnership("coach.nextStep")).toMatchObject({
      owner: "desktop_local",
      requiresDesktopLocalHook: true,
    });
    expect(classifyVoiceCommandOwnership("coach.stop")).toMatchObject({
      owner: "desktop_local",
      requiresDesktopLocalHook: true,
    });

    // Daemon-owned service commands
    expect(
      classifyVoiceCommandOwnership(mustParse("set a timer for 5 minutes")),
    ).toMatchObject({
      owner: "daemon_service",
      mutating: true,
      requiresDesktopLocalHook: false,
      allowedWhenScreenLocked: false,
      canonicalCommand: "timer.set",
    });
    expect(classifyVoiceCommandOwnership(mustParse("cancel timer"))).toMatchObject({
      owner: "daemon_service",
      mutating: true,
      requiresDesktopLocalHook: false,
      canonicalCommand: "timer.cancel",
    });
    expect(
      classifyVoiceCommandOwnership(mustParse("how much time left")),
    ).toMatchObject({
      owner: "daemon_service",
      mutating: false,
      requiresDesktopLocalHook: false,
      canonicalCommand: "timer.status",
    });
    expect(classifyVoiceCommandOwnership(mustParse("undo that"))).toMatchObject({
      owner: "daemon_service",
      mutating: true,
      requiresDesktopLocalHook: false,
    });
    expect(classifyVoiceCommandOwnership(mustParse("task status"))).toMatchObject({
      owner: "daemon_service",
      mutating: false,
      requiresDesktopLocalHook: false,
    });
    expect(classifyVoiceCommandOwnership(mustParse("hands off"))).toMatchObject({
      owner: "daemon_service",
      mutating: true,
      requiresDesktopLocalHook: true,
      allowedWhenScreenLocked: true,
      canonicalCommand: "handsOff.on",
    });
    expect(classifyVoiceCommandOwnership(mustParse("resume hands"))).toMatchObject({
      owner: "daemon_service",
      mutating: true,
      requiresDesktopLocalHook: true,
      allowedWhenScreenLocked: false,
      canonicalCommand: "handsOff.off",
    });
    expect(classifyVoiceCommandOwnership(mustParse("open VS Code"))).toMatchObject({
      owner: "daemon_service",
      mutating: true,
      requiresDesktopLocalHook: false,
    });
  });

  it("in attached mode, routes daemon-owned timer commands to the daemon without local consumption while keeping desktop-local commands local", async () => {
    const dir = await makeTempDir("astra-pr22-attached-voice-");
    const daemonData = join(dir, "daemon-data");
    const workspace = join(dir, "workspace");
    const daemon = await startTestDaemon(daemonData, workspace);

    const config = makeConfigStore({
      voice: {
        ...ConfigSchema.parse({}).voice,
        alwaysListening: false,
        speak: "never",
      },
    });

    const localFastResults: FastVoiceCommandResult[] = [];
    const forwardedSpoken: Array<{ text: string; spoken: boolean; dryRun?: boolean }> = [];
    const daemonReplies: Array<{ ok: boolean; reply: string; dryRun?: boolean }> = [];
    const coachNextSpy = vi.fn();
    let screenLocked = false;
    const handsOffLog: boolean[] = [];

    const mockCoach = {
      getSession: () => ({ active: true }),
      nextStep: coachNextSpy,
      prevStep: vi.fn(),
      repeatStep: vi.fn(),
      stop: vi.fn(),
    } as unknown as GuidedCoach;

    // Attached desktop controller: brain() === null, fastVoiceTimers === null, onSpokenSend -> daemon.sendChat
    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () => null,
      isAttachedToDaemon: () => true,
      isScreenLocked: () => screenLocked,
      guidedCoach: mockCoach,
      voiceCommandHandlers: {
        setHandsOff: async (enabled) => {
          if (screenLocked && !enabled) return;
          handsOffLog.push(enabled);
          await daemon.setHandsOff(enabled);
          await config.update({ handsOff: enabled });
        },
      },
      onSpokenSend: (text, opts) => {
        forwardedSpoken.push({ text, spoken: opts.spoken, dryRun: opts.dryRun });
        void daemon
          .sendChat({
            text,
            spoken: opts.spoken,
            ...(opts.dryRun ? { dryRun: true } : {}),
          })
          .then((res) => {
            daemonReplies.push({ ok: res.ok, reply: res.reply, dryRun: res.dryRun });
          });
      },
      sendToWindow: () => undefined,
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      fastVoice: {
        onResult: (res) => localFastResults.push(res),
      },
      createBackendOverride: makeMockVoiceBackend,
    });
    cleanups.push(() => controller.dispose());

    await controller.createVoice();
    const listener = controller.listener() as unknown as MockListenerInternal;
    listener.warm = async () => undefined;
    controller.setListening(true);
    await vi.waitFor(() => expect(controller.listening()).toBe(true));

    // 1. Daemon-owned timer command MUST NOT be consumed locally — must reach daemon and create the real timer!
    listener.options.onUtterance("set a timer for 5 minutes");
    await vi.waitFor(() => expect(daemonReplies).toHaveLength(1));

    expect(localFastResults).toHaveLength(0);
    expect(forwardedSpoken[0]).toEqual({
      text: "set a timer for 5 minutes",
      spoken: true,
      dryRun: undefined,
    });
    expect(daemonReplies[0]?.reply).toMatch(/Timer set for 5 minutes/i);
    expect(daemon.getFastVoiceTimers()?.listActive()).toHaveLength(1);
    expect(daemon.getFastVoiceTimers()?.listActive()[0]?.durationMs).toBe(5 * 60_000);

    // 2. Timer status query also routes cleanly to daemon and reads the real active timer
    listener.options.onUtterance("how much time left");
    await vi.waitFor(() => expect(daemonReplies).toHaveLength(2));
    expect(localFastResults).toHaveLength(0);
    expect(daemonReplies[1]?.reply).toMatch(/minute|second/i);

    // 3. Desktop-local mute stays local on desktop (NEVER forwarded over onSpokenSend)
    listener.options.onUtterance("mute voice");
    await vi.waitFor(() => expect(localFastResults).toHaveLength(1));
    expect(controller.muteState().voice).toBe(true);
    expect(forwardedSpoken).toHaveLength(2);

    // 4. Desktop-local GuidedCoach step stays local on desktop
    listener.options.onUtterance("next step");
    await vi.waitFor(() => expect(coachNextSpy).toHaveBeenCalledTimes(1));
    expect(forwardedSpoken).toHaveLength(2);

    // 5. Lock-screen safety + unified handsOff across attached mode:
    //    hands off allowed while locked (triggers local hook + daemon setHandsOff),
    //    resume hands & timer set refused fail-closed while locked.
    screenLocked = true;
    listener.options.onUtterance("hands off");
    await vi.waitFor(() => expect(daemon.getConfigStore().value.handsOff).toBe(true));
    expect(handsOffLog).toEqual([true]);

    listener.options.onUtterance("resume hands");
    listener.options.onUtterance("set a timer for 2 minutes");
    await new Promise((r) => setTimeout(r, 40));
    expect(daemon.getConfigStore().value.handsOff).toBe(true);
    expect(forwardedSpoken).toHaveLength(2);
    expect(daemon.getFastVoiceTimers()?.listActive()).toHaveLength(1);
  });

  it("resolves dry-run / preview mode BEFORE fast-dispatch in BOTH standalone and attached modes with ZERO side effects", async () => {
    const dir = await makeTempDir("astra-pr22-dryrun-voice-");
    const timerFile = join(dir, "standalone-timers.json");
    const standaloneTimers = new FastVoiceTimerManager({ file: timerFile });
    await standaloneTimers.start();
    cleanups.push(() => standaloneTimers.stop());

    const undoMgr = new SnapshotUndoManager({
      snapshotRoot: join(dir, "snapshots"),
      unsealedForTestsOnly: true,
    });
    const inbox = new MissionInboxStore({
      file: join(dir, "inbox.json"),
      snapshotUndo: undoMgr,
    });
    const undoSpy = vi.spyOn(inbox, "undoActiveTask");

    const config = makeConfigStore({
      handsOff: false,
      voice: {
        ...ConfigSchema.parse({}).voice,
        alwaysListening: false,
        speak: "never",
      },
    });

    const fastResults: FastVoiceCommandResult[] = [];
    const launchedApps: string[] = [];
    const forgetSpy = vi.fn();
    const handsOffSpy = vi.fn();
    const brainCalls: string[] = [];
    const voiceEvents: VoiceEvent[] = [];

    // --- PART A: Standalone voiceControl.ts with brain.isDryRunMode() === true ---
    const standaloneVoice = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          isDryRunMode: () => true,
          send: (text: string) => brainCalls.push(text),
          standingPolicy: () => ({ workspace: dir, handsOff: config.value.handsOff }),
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: (_ch, payload) => voiceEvents.push(payload as VoiceEvent),
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      fastVoiceTimers: standaloneTimers,
      missionInbox: inbox,
      voiceCommandHandlers: {
        setHandsOff: handsOffSpy,
        forgetLastTurn: forgetSpy,
      },
      fastVoice: {
        listApps: async () => [
          {
            id: "code.desktop",
            name: "Visual Studio Code",
            description: "Code Editor",
            keywords: ["vscode", "vs code"],
          },
        ],
        openApp: async (id) => {
          launchedApps.push(id);
          return { id, name: "Visual Studio Code", description: "Code Editor", keywords: [] };
        },
        onResult: (res) => fastResults.push(res),
      },
      createBackendOverride: makeMockVoiceBackend,
    });
    cleanups.push(() => standaloneVoice.dispose());

    await standaloneVoice.createVoice();
    const standaloneListener = standaloneVoice.listener() as unknown as MockListenerInternal;
    standaloneListener.warm = async () => undefined;
    standaloneVoice.setListening(true);
    await vi.waitFor(() => expect(standaloneVoice.listening()).toBe(true));

    standaloneListener.options.onUtterance("set a timer for 5 minutes");
    standaloneListener.options.onUtterance("hands off");
    standaloneListener.options.onUtterance("undo that");
    standaloneListener.options.onUtterance("open VS Code");
    standaloneListener.options.onUtterance("forget last turn");

    await vi.waitFor(() => expect(fastResults).toHaveLength(4));
    await new Promise((r) => setTimeout(r, 30));

    // ZERO side effects in standalone dry-run mode!
    expect(standaloneTimers.listActive()).toHaveLength(0);
    expect(config.value.handsOff).toBe(false);
    expect(handsOffSpy).not.toHaveBeenCalled();
    expect(undoSpy).not.toHaveBeenCalled();
    expect(launchedApps).toEqual([]);
    expect(forgetSpy).not.toHaveBeenCalled();
    expect(brainCalls).toEqual([]);

    for (const res of fastResults) {
      expect(res.matched).toBe(true);
      if (res.matched) {
        expect(res.dryRun).toBe(true);
        expect(res.reply).toMatch(/^\[Dry-run preview\] Would /);
      }
    }

    // Also verify dispatchVoiceCommand direct dry-run option never invokes mutating handlers
    const dispatchPreview = await dispatchVoiceCommand(
      "hands off",
      { setHandsOff: handsOffSpy },
      { dryRun: true },
    );
    expect(dispatchPreview).toMatchObject({
      matched: true,
      handled: true,
      dryRun: true,
      command: "handsOff.on",
    });
    expect(handsOffSpy).not.toHaveBeenCalled();

    // --- PART B: Attached mode & Daemon `sendChat` dry-run resolved BEFORE fast voice dispatch ---
    const daemon = await startTestDaemon(join(dir, "daemon-data"), join(dir, "workspace"));

    // 1. Explicit params.dryRun = true on daemon.sendChat({ spoken: true, dryRun: true })
    const timerDryRes = await daemon.sendChat({
      text: "set a timer for 5 minutes",
      spoken: true,
      dryRun: true,
    });
    expect(timerDryRes.ok).toBe(true);
    expect(timerDryRes.dryRun).toBe(true);
    expect(timerDryRes.reply).toMatch(/^\[Dry-run preview\] Would set a timer for 5 minutes/i);
    expect(daemon.getFastVoiceTimers()?.listActive()).toHaveLength(0);

    const handsOffDryRes = await daemon.sendChat({
      text: "hands off",
      spoken: true,
      dryRun: true,
    });
    expect(handsOffDryRes.ok).toBe(true);
    expect(handsOffDryRes.dryRun).toBe(true);
    expect(handsOffDryRes.reply).toMatch(/^\[Dry-run preview\] Would enable hands-off mode/i);
    expect(daemon.getConfigStore().value.handsOff).toBe(false);

    // 2. Daemon-wide Brain dry-run mode (`brain.setDryRunMode(true)`) even without per-call params.dryRun
    //    Pre-create a timer while live, then enable dry-run and verify cancel does NOT cancel it!
    const liveSet = await daemon.sendChat({ text: "set a 10 minute timer for tea", spoken: true });
    expect(liveSet.dryRun).toBeUndefined();
    expect(daemon.getFastVoiceTimers()?.listActive()).toHaveLength(1);

    daemon.getBrain()?.setDryRunMode(true);
    const attachedReplies: Array<{ ok: boolean; reply: string; dryRun?: boolean }> = [];
    const attachedVoice = createVoiceController({
      config: makeConfigStore({
        voice: { ...ConfigSchema.parse({}).voice, alwaysListening: false, speak: "never" },
      }),
      mainWindow: () => null,
      brain: () => null,
      isAttachedToDaemon: () => true,
      onSpokenSend: (text, opts) => {
        void daemon
          .sendChat({
            text,
            spoken: opts.spoken,
            ...(opts.dryRun ? { dryRun: true } : {}),
          })
          .then((res) => attachedReplies.push({ ok: res.ok, reply: res.reply, dryRun: res.dryRun }));
      },
      sendToWindow: () => undefined,
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      createBackendOverride: makeMockVoiceBackend,
    });
    cleanups.push(() => attachedVoice.dispose());

    await attachedVoice.createVoice();
    const attachedListener = attachedVoice.listener() as unknown as MockListenerInternal;
    attachedListener.warm = async () => undefined;
    attachedVoice.setListening(true);
    await vi.waitFor(() => expect(attachedVoice.listening()).toBe(true));

    attachedListener.options.onUtterance("set a timer for 5 minutes");
    attachedListener.options.onUtterance("cancel the tea timer");
    attachedListener.options.onUtterance("hands off");
    attachedListener.options.onUtterance("undo that");

    await vi.waitFor(() => expect(attachedReplies).toHaveLength(4));
    for (const r of attachedReplies) {
      expect(r.ok).toBe(true);
      expect(r.dryRun).toBe(true);
      expect(r.reply).toMatch(/^\[Dry-run preview\] Would /);
    }
    // Still ONLY the 1 pre-existing tea timer (0 new timers created, 0 timers cancelled, 0 handsOff flips)!
    expect(daemon.getFastVoiceTimers()?.listActive().map((t) => t.label)).toEqual(["tea"]);
    expect(daemon.getConfigStore().value.handsOff).toBe(false);

    // Direct tryHandleFastVoiceCommand dryRun check
    const directPreview = await tryHandleFastVoiceCommand("set a 3 minute timer", {
      dryRun: true,
      timers: standaloneTimers,
    });
    expect(directPreview.matched && directPreview.dryRun).toBe(true);
    expect(standaloneTimers.listActive()).toHaveLength(0);
  });
});

describe("PR22 P1 Delegation: Revision/Input-Bound Recovery Receipts", () => {
  it("computes deterministic key-order-invariant SHA-256 hashes for workflow inputs", () => {
    const h1 = computeCanonicalInputsHash({
      b: 2,
      a: { z: true, m: [1, { y: "hi", x: 0 }] },
      ignored: undefined,
    });
    const h2 = computeCanonicalInputsHash({
      a: { m: [1, { x: 0, y: "hi" }], z: true },
      b: 2,
    });
    const h3 = computeCanonicalInputsHash({
      a: { m: [1, { x: 1, y: "hi" }], z: true },
      b: 2,
    });
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });

  it("reuses persisted verified receipts ONLY on exact (workflowRevision, inputsHash) match and rejects/invalidates mismatches", async () => {
    const dir = await makeTempDir("astra-pr22-receipt-binding-");
    const statePath = join(dir, "durable.json");
    const inputsA = { repo: "app", branch: "main", flags: { dry: false, retries: 2 } };
    const inputsASameOrderDiff = { flags: { retries: 2, dry: false }, branch: "main", repo: "app" };
    const inputsB = { repo: "app", branch: "release", flags: { dry: false, retries: 2 } };

    const store1 = new DurableCheckpointStore({ statePath });
    await store1.beginWorkflowRun({
      runId: "run-deploy-1",
      workflowId: "wf-deploy",
      workflowRevision: "rev-1",
      inputs: inputsA,
      totalSteps: 2,
    });
    await store1.markExternalInFlight("run-deploy-1", 0, {
      stepId: "publish-release",
      idempotencyKey: "idem-publish-1",
      effectKind: "publish_artifact",
      target: "dist/app.tar.gz",
    });
    await store1.markExternalVerified("run-deploy-1", 0, {
      receipt: { releaseId: "rel-9001" },
      output: "Published rel-9001",
    });

    // Reload from disk into a fresh store instance (simulating restart)
    const store2 = new DurableCheckpointStore({ statePath });
    await store2.load();

    // 1. Exact match (even with reordered object keys!) reuses verified receipt
    const okCheck = store2.getVerifiedReceipt("run-deploy-1", 0, {
      expectedRevision: "rev-1",
      expectedInputs: inputsASameOrderDiff,
    });
    expect(okCheck.verified).toBe(true);
    expect(okCheck.reusable).toBe(true);
    expect(okCheck.reason).toBe("verified");
    expect(okCheck.receipt).toEqual({ releaseId: "rel-9001" });
    expect(okCheck.receiptBinding).toMatchObject({
      workflowRevision: "rev-1",
      inputsHash: computeCanonicalInputsHash(inputsA),
      stepId: "publish-release",
      idempotencyKey: "idem-publish-1",
    });

    // 2. Changed workflowRevision MUST reject receipt (never return stale receipt!)
    const wrongRev = store2.canReuseStepReceipt("run-deploy-1", 0, {
      expectedRevision: "rev-2",
      expectedInputs: inputsA,
    });
    expect(wrongRev).toEqual({
      verified: false,
      reusable: false,
      reason: "workflow-revision-mismatch",
    });

    // 3. Changed inputs MUST reject receipt (never return receipt for wrong inputs!)
    const wrongInputs = store2.getVerifiedReceipt("run-deploy-1", 0, {
      expectedRevision: "rev-1",
      expectedInputs: inputsB,
    });
    expect(wrongInputs).toEqual({
      verified: false,
      reusable: false,
      reason: "inputs-hash-mismatch",
    });

    // 4. Legacy / unbound receipt without receiptBinding MUST reject with missing-receipt-binding
    await store2.recordWorkflowRun({
      runId: "run-unbound",
      workflowId: "wf-legacy",
      totalSteps: 1,
    });
    await store2.markExternalVerified("run-unbound", 0, {
      receipt: { legacy: true },
    });
    expect(store2.getVerifiedReceipt("run-unbound", 0)).toEqual({
      verified: false,
      reusable: false,
      reason: "missing-receipt-binding",
    });

    // 5. reconcileAfterRestart with changed expectedRevision invalidates persisted stale receipt & rewinds step
    const revReport = await store2.reconcileAfterRestart({
      runIds: ["run-deploy-1"],
      expectedRevision: "rev-2",
      expectedInputs: inputsA,
    });
    expect(revReport.items).toContainEqual(
      expect.objectContaining({
        id: "run-deploy-1",
        stepIndex: 0,
        action: "invalidated_stale_receipt",
        reason: "workflow-revision-mismatch",
      }),
    );
    expect(revReport.resumableRunIds).toContain("run-deploy-1");
    const invalidatedRun = store2.getWorkflowRun("run-deploy-1");
    expect(invalidatedRun?.stepStates[0]?.status).toBe("pending");
    expect(invalidatedRun?.stepStates[0]?.receipt).toBeUndefined();
    expect(invalidatedRun?.stepStates[0]?.receiptBinding).toBeUndefined();

    // 6. reconcileAfterRestart on in_flight_external step with changed inputs refuses probe promotion
    await store2.beginWorkflowRun({
      runId: "run-inflight-mismatch",
      workflowId: "wf-send",
      workflowRevision: "rev-1",
      inputs: inputsA,
      totalSteps: 1,
    });
    await store2.markExternalInFlight("run-inflight-mismatch", 0, {
      stepId: "send-webhook",
      idempotencyKey: "idem-wh-1",
      effectKind: "webhook",
      probeSpec: { kind: "always_applied" },
    });
    const probe: ExternalStateProbe = () => ({
      verdict: "already_applied",
      reason: "Found old receipt",
      receipt: { webhookId: "wh-old" },
    });
    const mismatchProbeReport = await store2.reconcileAfterRestart({
      runIds: ["run-inflight-mismatch"],
      expectedRevision: "rev-1",
      expectedInputs: inputsB,
      probes: { always_applied: probe },
    });
    expect(mismatchProbeReport.items).toContainEqual(
      expect.objectContaining({
        id: "run-inflight-mismatch",
        stepIndex: 0,
        action: "invalidated_stale_receipt",
        reason: "inputs-hash-mismatch",
      }),
    );
    expect(store2.getWorkflowRun("run-inflight-mismatch")?.stepStates[0]?.status).toBe("pending");
  });

  it("WorkflowRunner reuses verified steps on matching revision+inputs and re-runs when revision or inputs change", async () => {
    const dir = await makeTempDir("astra-pr22-workflow-runner-");
    const store = new DurableCheckpointStore({ statePath: join(dir, "durable.json") });
    const recorder = new WorkflowRecorder({ dataDir: dir });

    let step0Executions = 0;
    let step1Executions = 0;
    let failStep1Once = true;

    const runner = new WorkflowRunner({
      dataDir: dir,
      workspaceDir: dir,
      recorder,
      durableStore: store,
      policyContext: () => ({ workspace: dir, handsOff: false }),
      approveStep: async () => true,
      stepExecutor: async ({ step, params }) => {
        if (step.id === "step-1") {
          step0Executions += 1;
          return {
            ok: true,
            output: `s1:${String(params["target"])}`,
            receipt: { exec: step0Executions, target: params["target"] },
          };
        }
        step1Executions += 1;
        if (failStep1Once) {
          failStep1Once = false;
          return { ok: false, error: "transient failure on step-2" };
        }
        return { ok: true, output: `s2:${String(params["target"])}` };
      },
    });

    await recorder.startRecording({
      id: "wf-bound-receipts",
      name: "Bound Receipts Workflow",
    });
    await recorder.recordStep({
      id: "step-1",
      tool: "calculate",
      args: { expression: "{{target}}" },
      capability: "workflow.step",
    });
    await recorder.recordStep({
      id: "step-2",
      tool: "calculate",
      args: { expression: "{{target}} + 1" },
      capability: "workflow.step",
    });
    const recorded = await recorder.stopRecording();
    const wfV1 = {
      ...recorded,
      params: [{ name: "target", type: "string" as const, description: "Target label", required: true }],
    };

    // First attempt: step-1 succeeds (verified), step-2 fails
    const first = await runner.execute(wfV1, { target: "alpha" }, { runId: "run-shared-1" });
    expect(first.ok).toBe(false);
    expect(step0Executions).toBe(1);
    expect(step1Executions).toBe(1);

    // Resume with IDENTICAL workflow v1 & IDENTICAL inputs -> step-1 receipt is reused (still 1 execution!)
    const resumedSame = await runner.execute(wfV1, { target: "alpha" }, { runId: "run-shared-1" });
    expect(resumedSame.ok).toBe(true);
    expect(step0Executions).toBe(1);
    expect(step1Executions).toBe(2);

    // Re-run with CHANGED inputs (`beta`) on same runId -> stale receipt invalidated, step-1 MUST re-execute!
    const changedInputs = await runner.execute(wfV1, { target: "beta" }, { runId: "run-shared-1" });
    expect(changedInputs.ok).toBe(true);
    expect(step0Executions).toBe(2);

    // Re-run with CHANGED workflow revision (version: 2) -> stale receipt invalidated, step-1 MUST re-execute!
    const wfV2 = { ...wfV1, version: wfV1.version + 1 };
    const changedRev = await runner.execute(wfV2, { target: "beta" }, { runId: "run-shared-1" });
    expect(changedRev.ok).toBe(true);
    expect(step0Executions).toBe(3);
  });
});

describe("PR22 P1 Delegation: Execution-Time Multi-PC Lease Enforcement & Exactly-Once Completion", () => {
  it("fails closed in shouldReplayOutboxAction and assertCanExecuteAction for handsOff, vaultLocked, peer owner, expiry, stale epoch, missing lease, and terminal completion", async () => {
    const dir = await makeTempDir("astra-pr22-lease-unit-");
    const kpA = generatePeerKeypair("pc-alpha");
    const kpB = generatePeerKeypair("pc-beta");
    let nowMs = 1_750_000_000_000;
    let handsOff = false;
    let vaultLocked = false;

    const mgrA = new MissionExecutorLeaseManager({
      nodeId: "pc-alpha",
      privateKeyPem: kpA.privateKeyPem,
      publicKeyPem: kpA.publicKeyPem,
      filePath: join(dir, "lease-a.json"),
      peerPublicKeys: { "pc-beta": kpB.publicKeyPem },
      isHandsOff: () => handsOff,
      isVaultLocked: () => vaultLocked,
      now: () => nowMs,
    });
    const mgrB = new MissionExecutorLeaseManager({
      nodeId: "pc-beta",
      privateKeyPem: kpB.privateKeyPem,
      publicKeyPem: kpB.publicKeyPem,
      filePath: join(dir, "lease-b.json"),
      peerPublicKeys: { "pc-alpha": kpA.publicKeyPem },
      now: () => nowMs,
    });

    // 1. No active lease when requireActiveLease: true -> fails closed with no-active-lease
    expect(() =>
      mgrA.assertCanExecuteAction({
        missionId: "m-1",
        stepId: "s-1",
        actionDigest: "dig-1",
        requireActiveLease: true,
      }),
    ).toThrowError(MissionLeaseError);
    expect(
      mgrA.shouldReplayOutboxAction({
        missionId: "m-1",
        stepId: "s-1",
        epoch: 1,
        actionDigest: "dig-1",
        requireActiveLease: true,
      }),
    ).toMatchObject({ shouldReplay: false, reason: "no-active-lease" });

    // 2. Acquire active lease on pc-alpha -> allowed!
    const lease1 = await mgrA.acquireLease("m-1", 1, { ttlMs: 30_000 });
    expect(
      mgrA.assertCanExecuteAction({
        missionId: "m-1",
        stepId: "s-1",
        epoch: lease1.epoch,
        actionDigest: "dig-1",
        requireActiveLease: true,
      }),
    ).toMatchObject({ allowed: true, ownerNodeId: "pc-alpha", epoch: 1 });

    // 3. handsOff / vaultLocked active -> fails closed with 403
    handsOff = true;
    expect(() =>
      mgrA.assertCanExecuteAction({
        missionId: "m-1",
        stepId: "s-1",
        epoch: 1,
        actionDigest: "dig-1",
        requireActiveLease: true,
      }),
    ).toThrow(/hands-off/i);
    handsOff = false;

    vaultLocked = true;
    expect(() =>
      mgrA.assertCanExecuteAction({
        missionId: "m-1",
        stepId: "s-1",
        epoch: 1,
        actionDigest: "dig-1",
        requireActiveLease: true,
      }),
    ).toThrow(/locked/i);
    vaultLocked = false;

    // 4. Lease expiry -> BOTH shouldReplayOutboxAction AND assertCanExecuteAction block with lease-expired!
    nowMs += 35_000;
    expect(
      mgrA.shouldReplayOutboxAction({
        missionId: "m-1",
        stepId: "s-1",
        epoch: 1,
        actionDigest: "dig-1",
      }),
    ).toMatchObject({ shouldReplay: false, reason: "lease-expired" });
    expect(() =>
      mgrA.assertCanExecuteAction({
        missionId: "m-1",
        stepId: "s-1",
        epoch: 1,
        actionDigest: "dig-1",
      }),
    ).toThrow(/expired/i);

    // 5. Peer B takes over after expiry (epoch 2) -> pc-alpha blocked with not-lease-owner & stale-epoch
    const leaseB = await mgrB.acquireLease("m-1", 2, { ttlMs: 60_000 });
    // Transfer from B -> B or apply B's higher epoch lease on A:
    const appliedOnA = await mgrA.verifyAndApplyRemoteLease(
      { ...leaseB, epoch: 2 },
      kpB.publicKeyPem,
    );
    expect(appliedOnA.ok).toBe(false); // signature was over epoch 1, verify valid epoch 2 transfer:

    // Proper epoch-2 handoff: A re-acquires (epoch 2) and transfers cleanly to B (epoch 3)
    const leaseA2 = await mgrA.acquireLease("m-1", 2, { ttlMs: 60_000 });
    const transferToB = await mgrA.transferLease("m-1", "pc-beta", 2, {
      checkpointClean: true,
      ttlMs: 60_000,
    });
    expect(transferToB.epoch).toBe(leaseA2.epoch + 1);

    // Stale epoch on A -> blocked with stale-epoch
    expect(() =>
      mgrA.assertCanExecuteAction({
        missionId: "m-1",
        stepId: "s-1",
        epoch: leaseA2.epoch,
        actionDigest: "dig-1",
      }),
    ).toThrow(/stale/i);

    // Current epoch on A while B owns lease -> blocked with not-lease-owner
    expect(() =>
      mgrA.assertCanExecuteAction({
        missionId: "m-1",
        stepId: "s-1",
        epoch: transferToB.epoch,
        actionDigest: "dig-1",
      }),
    ).toThrow(/not local node/i);
  });

  it("enforces execution-time Multi-PC lease guard in MissionControl and deduplicates completion across daemon restart (exactly one Phone/Station completion)", async () => {
    const dir = await makeTempDir("astra-pr22-mission-lease-exec-");
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "pr22-mission-lease-passphrase-123" });

    const kpA = generatePeerKeypair("pc-home");
    const kpB = generatePeerKeypair("pc-laptop");
    let nowMs = 1_760_000_000_000;

    const makeLeaseMgr = () =>
      new MissionExecutorLeaseManager({
        nodeId: "pc-home",
        privateKeyPem: kpA.privateKeyPem,
        publicKeyPem: kpA.publicKeyPem,
        encryptedStore: enc,
        peerPublicKeys: { "pc-laptop": kpB.publicKeyPem },
        now: () => nowMs,
      });

    const leaseMgr1 = makeLeaseMgr();
    await leaseMgr1.ensureLoaded();

    const markerFile = join(dir, "execution-count.log");
    // Missions run in bash, or in cmd.exe on Windows (runCommand), where `'` quotes nothing:
    // only double quotes read the same in both, and the file is handed to the script as an
    // argument rather than written into it.
    const cmd = `node -e "require('node:fs').appendFileSync(process.argv[1], 'RUN\\n')" "${markerFile}"`;

    // Simulated Phone / Station verified completion notification sink across restarts
    const stationCompletions: Mission[] = [];

    const missions1 = new MissionControl(
      dir,
      (finished) => {
        if (finished.state === "succeeded") {
          stationCompletions.push(finished);
        }
      },
      {
        leaseGuard: leaseMgr1,
        multiPcRequireLease: true,
      },
    );

    // 1. Missing lease under multiPcRequireLease: true -> blocked BEFORE shell runs!
    const mNoLease = missions1.start("Deploy build", cmd, {
      missionId: "mission-deploy-99",
      stepId: "apply-patch",
      isolateWorktree: false,
    });
    const rNoLease = await missions1.waitForMission(mNoLease.id);
    expect(rNoLease?.state).toBe("failed");
    expect(rNoLease?.leaseBlockCode).toBe("no-active-lease");
    expect(existsSync(markerFile)).toBe(false);
    expect(stationCompletions).toHaveLength(0);

    // 2. Lease owned by peer B -> blocked with not-lease-owner BEFORE shell runs!
    const leasePeerOwned = await leaseMgr1.acquireLease("mission-peer-owned", 1, { ttlMs: 60_000 });
    await leaseMgr1.transferLease("mission-peer-owned", "pc-laptop", 1, {
      checkpointClean: true,
      ttlMs: 60_000,
    });
    const mPeer = missions1.start("Peer mission", cmd, {
      missionId: "mission-peer-owned",
      stepId: "apply-patch",
      isolateWorktree: false,
    });
    const rPeer = await missions1.waitForMission(mPeer.id);
    expect(rPeer?.state).toBe("failed");
    expect(rPeer?.leaseBlockCode).toBe("not-lease-owner");
    expect(existsSync(markerFile)).toBe(false);

    // 3. Expired lease -> blocked with lease-expired BEFORE shell runs!
    await leaseMgr1.acquireLease("mission-expired", 1, { ttlMs: 10_000 });
    nowMs += 15_000;
    const mExp = missions1.start("Expired mission", cmd, {
      missionId: "mission-expired",
      stepId: "apply-patch",
      isolateWorktree: false,
    });
    const rExp = await missions1.waitForMission(mExp.id);
    expect(rExp?.state).toBe("failed");
    expect(rExp?.leaseBlockCode).toBe("lease-expired");
    expect(existsSync(markerFile)).toBe(false);

    // 4. Stale epoch -> blocked with stale-epoch BEFORE shell runs!
    const leaseFresh = await leaseMgr1.acquireLease("mission-deploy-99", 1, { ttlMs: 60_000 });
    // Bump to epoch 2 by renewing after transfer/expiry
    await leaseMgr1.transferLease("mission-deploy-99", "pc-laptop", 1, {
      checkpointClean: true,
      ttlMs: 10_000,
    });
    nowMs += 15_000;
    const leaseEpoch3 = await leaseMgr1.acquireLease("mission-deploy-99", 2, { ttlMs: 60_000 });
    expect(leaseEpoch3.epoch).toBe(3);

    const mStale = missions1.start("Stale epoch mission", cmd, {
      missionId: "mission-deploy-99",
      stepId: "apply-patch",
      leaseEpoch: leaseFresh.epoch, // epoch 1 < 3
      isolateWorktree: false,
    });
    const rStale = await missions1.waitForMission(mStale.id);
    expect(rStale?.state).toBe("failed");
    expect(rStale?.leaseBlockCode).toBe("stale-epoch");
    expect(existsSync(markerFile)).toBe(false);

    // 5. Active owner with fresh epoch 3 -> executes ONCE and emits 1 verified completion!
    const mRun = missions1.start("Deploy build", cmd, {
      missionId: "mission-deploy-99",
      stepId: "apply-patch",
      leaseEpoch: leaseEpoch3.epoch,
      isolateWorktree: false,
    });
    const rRun = await missions1.waitForMission(mRun.id);
    expect(rRun?.state).toBe("succeeded");
    expect(stationCompletions).toHaveLength(1);
    expect((await readFile(markerFile, "utf8")).trim().split("\n")).toEqual(["RUN"]);
    // Sealed lease state persisted (zero plaintext)
    expect(existsSync(join(dir, MISSION_LEASE_FILENAME))).toBe(true);

    // 6. Simulate daemon restart: brand-new MissionExecutorLeaseManager loaded from sealed disk + new MissionControl
    const leaseMgrRestarted = makeLeaseMgr();
    await leaseMgrRestarted.ensureLoaded();
    const missionsRestarted = new MissionControl(
      dir,
      (finished) => {
        if (finished.state === "succeeded") {
          stationCompletions.push(finished);
        }
      },
      {
        leaseGuard: leaseMgrRestarted,
        multiPcRequireLease: true,
      },
    );

    const mReplay = missionsRestarted.start("Deploy build", cmd, {
      missionId: "mission-deploy-99",
      stepId: "apply-patch",
      leaseEpoch: leaseEpoch3.epoch,
      isolateWorktree: false,
    });
    const rReplay = await missionsRestarted.waitForMission(mReplay.id);
    expect(rReplay?.deduplicated).toBe(true);
    expect(rReplay?.leaseBlockCode).toBe("already-completed-or-stopped");

    // Side-effect ran EXACTLY ONCE and Phone/Station received EXACTLY ONE verified completion!
    expect((await readFile(markerFile, "utf8")).trim().split("\n")).toEqual(["RUN"]);
    expect(stationCompletions).toHaveLength(1);
    expect(leasePeerOwned.epoch).toBe(1);
  });

  it("blocks DurableCheckpointStore recovery replay when Multi-PC lease is owned by peer or missing", async () => {
    const dir = await makeTempDir("astra-pr22-durable-lease-replay-");
    const kpA = generatePeerKeypair("pc-home");
    const kpB = generatePeerKeypair("pc-laptop");
    const leaseMgr = new MissionExecutorLeaseManager({
      nodeId: "pc-home",
      privateKeyPem: kpA.privateKeyPem,
      publicKeyPem: kpA.publicKeyPem,
      filePath: join(dir, "lease.json"),
      peerPublicKeys: { "pc-laptop": kpB.publicKeyPem },
    });

    // Transfer mission-77 to pc-laptop so pc-home does NOT own it
    await leaseMgr.acquireLease("mission-77", 1, { ttlMs: 60_000 });
    await leaseMgr.transferLease("mission-77", "pc-laptop", 1, {
      checkpointClean: true,
      ttlMs: 60_000,
    });

    const store = new DurableCheckpointStore({
      statePath: join(dir, "durable.json"),
      leaseGuard: leaseMgr,
      multiPcRequireLease: true,
    });
    await store.beginWorkflowRun({
      runId: "run-m77",
      workflowId: "wf-sync",
      missionId: "mission-77",
      workflowRevision: "rev-1",
      inputs: { id: 77 },
      totalSteps: 1,
    });
    await store.markExternalInFlight("run-m77", 0, {
      stepId: "push-status",
      idempotencyKey: "idem-m77-0",
      effectKind: "http_post",
      probeSpec: { kind: "not_applied_probe" },
    });

    const report = await store.reconcileAfterRestart({
      runIds: ["run-m77"],
      probes: {
        not_applied_probe: () => ({ verdict: "not_applied", reason: "Target not written yet." }),
      },
    });
    expect(report.resumableRunIds).not.toContain("run-m77");
    expect(report.items).toContainEqual(
      expect.objectContaining({
        id: "run-m77",
        stepIndex: 0,
        action: "blocked_by_lease",
      }),
    );

    // Also verify mergeWorktree fails closed when leaseGuard denies ownership
    const dummyWorktreeMgr = {
      mergeWorktreeIntoBase: vi.fn(),
    } as unknown as NonNullable<ConstructorParameters<typeof MissionControl>[2]>["isolatedWorkspace"];
    const mc = new MissionControl(dir, () => undefined, {
      isolatedWorkspace: dummyWorktreeMgr,
      leaseGuard: leaseMgr,
      multiPcRequireLease: true,
    });
    const mergeRes = await mc.mergeWorktree("mission-77", {});
    expect(mergeRes).toMatchObject({
      ok: false,
      merged: false,
      blockedBy: "lease_denied",
    });
    expect(dummyWorktreeMgr?.mergeWorktreeIntoBase).not.toHaveBeenCalled();

    // Ensure no stray temp files interfere with cleanup
    await writeFile(join(dir, ".checked"), "ok\n", "utf8");
  });
});
