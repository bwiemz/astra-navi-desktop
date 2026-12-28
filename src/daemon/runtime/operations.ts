import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { hasSavedUserDataFromSignals } from "../../core/keyRecovery.ts";
import type { HelperModelStatus } from "../../core/helperModels.ts";
import type { LocalEngine } from "../../core/engine.ts";
import type { FastVoiceAudioFrame, FastVoiceCommandResult } from "../../core/fastVoiceCommands.ts";
import type { DesktopApp } from "../../core/apps.ts";
import { freezeDataDir, ProfileQuiesceError } from "../../core/dataDirFreeze.ts";
import type { AcousticClassifierStatusView } from "../../shared/phase3SettingsIpc.ts";
import { type MissionInboxSource } from "../../core/missionInbox.ts";
import { persistPrivacyChoicesPatch, readPersistedPrivacyChoices } from "../../core/privacyLifecycle.ts";
import type { OfflineCoordinator } from "../../core/offlineCoordinator.ts";
import { killActiveWorkflows } from "../../core/wasmWorkflowRunner.ts";
import { olderCopies } from "../../core/erasurePlaces.ts";
import { EVERYTHING } from "../../core/wordsKept.ts";
import { WORD_PLACE_IDS, WORD_PLACES, type WordPlace } from "../../shared/wordPlaces.ts";
import type { Reach } from "../../core/reach.ts";
import { ensureLocalCopyKey } from "../../core/snapshotVault.ts";
import { VaultRagIndex, type VaultReindexStats } from "../../core/vaultRag.ts";
import type { BrainEvent, ConversationsForgotten } from "../../shared/ipc.ts";
import { type DaemonRpcContext, type DaemonRpcHandler } from "../ipcServer.ts";
import { collectDaemonSubsystemHealth } from "../handlers/evolutionSdftHandlers.ts";
import { buildEverydayRpcHandlers } from "../handlers/everydayRpc.ts";
import type { RecallModelStatus } from "../handlers/helperModelDownloads.ts";
import type { ChatSendInput, ChatSendResult } from "../handlers/chatHoldHandlers.ts";

import { settledWithin } from "../abortableWaits.ts";
import {
  buildDaemonCoreRpcHandlers,
  scheduleDaemonBackgroundServices,
} from "../bootstrap/backgroundSchedulers.ts";
import { dispatchDaemonChat } from "../bootstrap/chatDispatch.ts";
import { buildDefaultListenersStatus, startDaemonIpcServer } from "../bootstrap/ipcAndPlatformBoot.ts";
import type { RegisteredSubsystemEntry } from "../bootstrap/brainAndSubsystems.ts";
import type { ListenersRuntimeStatus } from "../../core/localApiServer.ts";
import type { PolicyContext } from "../../core/permissions.ts";
import type { AgentQueueManager } from "../../core/agentQueue.ts";
import type { IsolatedWorkspaceManager } from "../../core/isolatedWorkspace.ts";
import type { WorkflowRecorder } from "../../core/workflowRecorder.ts";
import type { WorkflowRunner } from "../../core/workflowRunner.ts";
import { createShipServices } from "../bootstrap/shipServices.ts";
import type { DaemonSubsystemContext, SubsystemLifecycleHooks } from "../runtimeTypes.ts";
import type { DaemonHealthReport, DaemonRuntimeHost } from "./types.ts";

const SUBSYSTEM_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export async function setDaemonConfigAt(
  self: DaemonRuntimeHost,
    path: string,
    value: unknown,
    options: { applyLive?: boolean } = {},
  ): Promise<{ path: string; value: unknown }> {
    const trimmedPath = path.trim();
    if (options.applyLive === true && trimmedPath === "handsOff") {
      if (typeof value !== "boolean") {
        throw new Error(`That is not a valid value for "${path}": expected boolean.`);
      }
      await self.setHandsOff(value);
      self.ipcServer?.broadcastEvent("config:changed", { path });
      self.ipcServer?.broadcastEvent("presence:changed", {});
      return { path, value: self.configGet(path) };
    }
    await self.config.setAtPath(path, value);
    if (options.applyLive === true) {
      self.syncRoutingAndOfflineFromConfig();
      await self.syncListenersFromConfig();
      await self.syncConnectorsFromConfig();
      self.ambientContinuity.syncFromConfig();
      self.brain?.markInstructionsDirty();
    }
    self.ipcServer?.broadcastEvent("config:changed", { path });
    self.ipcServer?.broadcastEvent("presence:changed", {});
    return { path, value: self.configGet(path) };
  }

export function setDaemonP6Locked(self: DaemonRuntimeHost, locked: boolean): void {
    const next = Boolean(locked);
    self.screenLocked = next;
    self.ambientContinuity.setLocked(next);
    void self.v5Handlers.reachyMini.onPrivacyStateChange({ screenLocked: next }).catch(() => undefined);
    void self.v5Handlers.visionVpi.onLockChanged(next).catch(() => undefined);
    if (next) {
      self.offMachineConsentedTargets.clear();
      self.theseTwo.onLock(); // both marks and a pending copy go (sleep reaches here as a lock)
      self.v5Handlers.memoryV7.releaseLockedCaches();
      self.v5Handlers.proactivityV7.releaseLockedCaches();
      self.v5Handlers.spatialMemory.releaseLockedCaches();
      self.v5Handlers.subWorkerCow.abortAll("vault-locked");
      self.v5Handlers.visionVpi.releaseLockedCaches();
      self.v5Handlers.realtimeReflex.releaseLockedCaches();
      self.v5Handlers.hardwareAuthConcierge.releaseLockedCaches();
      self.v5Handlers.spatialMemory.releaseLockedCaches();
      self.v5Handlers.executionEngine.releaseLockedCaches();
      self.v5Handlers.homeCluster.releaseLockedCaches();
      self.v5Handlers.a2aFleet.releaseLockedCaches();
      self.v5Handlers.durableHtn.releaseLockedCaches();
      self.v5Handlers.flourishing.releaseLockedCaches();
      self.v5Handlers.whiteBoxProbes.releaseLockedCaches();
      self.v5Handlers.vharness.releaseLockedCaches();
      self.v5Handlers.projectLoraDgm.releaseLockedCaches();
      self.v5Handlers.causalGround.releaseLockedCaches();
      self.v5Handlers.sel4Edge.releaseLockedCaches();
      self.v5Handlers.omniShadow.releaseLockedCaches();
      self.v5Handlers.roomTwin.releaseLockedCaches();
      self.v5Handlers.roboticsSafety.releaseLockedCaches();
      self.evolutionSdft.cancelActiveOvernightRun("screen locked");
      self.emitClearedGaze(false, true);
      self.missions?.handleVaultLock();
      void killActiveWorkflows("screen-lock").catch(() => undefined);
      self.vaultRagIndex = null;
      self.vaultRagRootsKey = "";
    } else {
      if (readPersistedPrivacyChoices(self.config).sessionLocalOnlyLocked) {
        self.engine?.markSessionLocalOnly({ cloudOnly: false });
      }
      if (!self.isLocked()) {
        void self.v5Handlers.causalGround.getLedger().hydrateIfPersisted().catch(() => undefined);
        void self.v5Handlers.sel4Edge.getSupervisor().hydrateIfPersisted().catch(() => undefined);
        void self.v5Handlers.omniShadow.hydrateIfPersisted().catch(() => undefined);
        void self.v5Handlers.roomTwin.hydrateIfPersisted().catch(() => undefined);
        void self.v5Handlers.roboticsSafety.getBridge().hydrateIfPersisted().catch(() => undefined);
        void self.v5Handlers.a2aFleet.hydrateIfPersisted().catch(() => undefined);
      }
    }
  }

export function killDaemonSyncHandsOff(self: DaemonRuntimeHost, off: boolean): void {
    self.ambientContinuity.setHandsOff(off);
    void self.v5Handlers.reachyMini.onPrivacyStateChange({ handsOff: off }).catch(() => undefined);
    void self.v5Handlers.visionVpi.onHandsOffChanged(off).catch(() => undefined);
    if (off) {
      self.offMachineConsentedTargets.clear();
      self.emitClearedGaze(true, false);
      self.missions?.abortAllSubWorkers("hands-off");
      self.board?.abortActiveSync();
      self.v5Handlers.subWorkerCow.abortAll("hands-off");
      self.evolutionSdft.cancelActiveOvernightRun("hands-off enabled");
      self.buildWatch.onHandsOff(true);
      self.vaultRagIndex = null;
      self.vaultRagRootsKey = "";
    } else {
      self.buildWatch.onHandsOff(false);
      if (readPersistedPrivacyChoices(self.config).sessionLocalOnlyLocked) {
        self.engine?.markSessionLocalOnly({ cloudOnly: false });
      }
    }
  }

export function hasDaemonSavedUserData(self: DaemonRuntimeHost): boolean {
    const cfg = self.config.value;
    const hasSecrets = Boolean(
      (cfg.search.braveApiKey ?? "").trim() ||
        cfg.inference.apiKey.trim() ||
        cfg.providers.openai.apiKey.trim() ||
        cfg.providers.anthropic.apiKey.trim() ||
        cfg.providers.gemini.apiKey.trim() ||
        cfg.mcp.servers.some(
          (s) =>
            Object.values(s.env ?? {}).some((v) => v.trim().length > 0) ||
            Object.values(s.headers ?? {}).some((v) => v.trim().length > 0),
        ),
    );
    return hasSavedUserDataFromSignals({
      memoryCount: self.memoryStore?.all().length ?? 0,
      conversationTurns: self.archive?.latest(1).length ?? 0,
      hasSecrets,
      missionsCount: self.board?.list().length ?? 0,
    });
  }

export async function ensureDaemonIpcServerStarted(self: DaemonRuntimeHost, localPrincipal: string): Promise<void> {
    if (self.ipcServer) return;
    self.ipcServer = await startDaemonIpcServer({
      dataPath: self.dataPath,
      options: self.options,
      localPrincipal,
      startGate: self.startGate,
      buildCoreRpcHandlers: () => self.buildCoreRpcHandlers(),
      getRegisteredRpcHandler: (method) => self.getRegisteredRpcHandler(method),
      getEncryptedStore: () => self.encryptedStore,
      getLockedError: () => self.lockedError,
      onUnlocked: async (unlockedStore) => {
        await self.finishBootWithUnlockedStore(unlockedStore);
      },
    });
  }

export async function setDaemonAcousticClassifierEnabled(self: DaemonRuntimeHost, enabled: boolean): Promise<AcousticClassifierStatusView> {
    if (enabled && self.config.value.handsOff) {
      throw new Error("Refused enabling AcousticEventClassifier while Hands-Off is active.");
    }
    if (self.config.value.hearing.acousticEvents !== enabled) {
      await self.config.update({
        hearing: {
          ...self.config.value.hearing,
          acousticEvents: enabled,
        },
      });
    }
    if (!enabled) {
      self.acousticEventLoop?.stop?.();
      await Promise.resolve(self.acousticEventLoop?.dispose?.()).catch(() => undefined);
      self.acousticEventLoop = null;
      return self.getAcousticClassifierStatus();
    }
    if (!self.acousticEventLoop) {
      const { LiveAcousticEventLoop } = await import("../../core/voice/acousticEventClassifier.ts");
      const loop = new LiveAcousticEventLoop({
        narrowedOnly: true,
        ...(self.attentionArbiter ? { attentionArbiter: self.attentionArbiter } : {}),
        ...(self.resourceGovernor ? { resourceGovernor: self.resourceGovernor } : {}),
        isHandsOff: () => self.config.value.handsOff === true,
        readAudioWindow: () => null,
        onAlert: ({ classification }) => {
          self.lastAcousticEvent = classification;
        },
      });
      self.acousticEventLoop = loop;
    }
    self.acousticEventLoop.setHandsOff(self.config.value.handsOff === true);
    self.acousticEventLoop.start?.();
    return self.getAcousticClassifierStatus();
  }

export async function pauseDaemonActiveQueueJobs(self: DaemonRuntimeHost, reason = "hands-off enabled"): Promise<number> {
    if (!self.agentQueue) return 0;
    let paused = 0;
    for (const job of self.agentQueue.listSync()) {
      if (job.state === "running" || job.state === "queued") {
        try {
          await self.agentQueue.pause(job.id);
          paused += 1;
        } catch {
          // ignore concurrent state transitions
        }
      }
    }
    if (paused > 0) {
      self.actions?.add({
        at: new Date().toISOString(),
        tool: "queue",
        detail: `Paused ${paused} agent queue job(s): ${reason}`,
        outcome: "done",
        asked: false,
        by: "system",
      });
    }
    return paused;
  }

export async function setDaemonHandsOff(self: DaemonRuntimeHost, off: boolean): Promise<void> {
    const epoch = (self.handsOffEpoch = (self.handsOffEpoch ?? 0) + 1);
    let workflowKillPromise: Promise<unknown> | null = null;
    if (off) {
      // Synchronous <1ms kill-switch for scoped capability grants, sub-workers, vault index & active WASM workflows before async I/O (`SA-5b` / `P6`).
      self.safetyHandle?.grantStore.revokeAll("hands-off");
      self.brain?.revokeAllGrants("hands-off");
      workflowKillPromise = killActiveWorkflows("hands-off").catch(() => undefined);
    }
    self.killSyncHandsOff(off);
    self.acousticEventLoop?.setHandsOff(off);
    self.reach?.station?.setHandsOff(off);
    self.ipcServer?.getBinaryAudioPlane()?.setHandsOff(off);

    const finishHandsOffPause = async (): Promise<void> => {
      // `killSyncHandsOff(true)` already aborted running mission steps synchronously, so
      // `pauseAll` MUST always finish even if a rapid `off = false` toggle arrived right after;
      // otherwise an aborted mission stays stuck in `"running"` where Resume does nothing.
      await self.board
        ?.pauseAll('Paused because "Hands off the controls" was enabled.', { byHandsOff: true })
        .catch(() => undefined);
      if (workflowKillPromise) await workflowKillPromise;
    };

    const run = async (): Promise<void> => {
      if (self.handsOffEpoch !== epoch) {
        if (off) await finishHandsOffPause();
        return;
      }
      if (off) {
        await self.cloudCascade
          .getManagedLlamaServer()
          ?.onPrivacyBoundary("hands-off")
          .catch(() => undefined);
        if (self.handsOffEpoch !== epoch) {
          await finishHandsOffPause();
          return;
        }
      }
      await Promise.resolve(self.vmcBridge?.setHandsOff(off)).catch(() => undefined);
      if (self.handsOffEpoch !== epoch) {
        if (off) await finishHandsOffPause();
        return;
      }
      await self.config.update({ handsOff: off });
      if (self.handsOffEpoch !== epoch) {
        if (off) await finishHandsOffPause();
        return;
      }
      await self.tacticalOfficer?.syncGates().catch(() => undefined);
      if (self.handsOffEpoch !== epoch) {
        if (off) await finishHandsOffPause();
        return;
      }
      if (!off) {
        // Her hands given back ("resume hands", from the desktop or the phone) end a takeover too.
        self.takeover.release();
        await self.board?.resumeHandsOffPaused().catch(() => undefined);
        return;
      }
      self.spatialBinder?.clearCursorPosition();
      self.brain?.interrupt();
      await self.guidedCoach?.stop().catch(() => undefined);
      if (self.handsOffEpoch !== epoch) {
        await finishHandsOffPause();
        return;
      }
      await self.research?.stopAll();
      if (self.handsOffEpoch !== epoch) {
        await finishHandsOffPause();
        return;
      }
      await self.missions?.stopAll();
      // The workers' copies stay: they hold work that waits for the owner to merge or discard it.
      await finishHandsOffPause();
      if (self.handsOffEpoch !== epoch) return;
      await self.pauseActiveQueueJobs("hands-off enabled");
    };

    const prev = self.handsOffChain ?? Promise.resolve();
    const next = prev.then(run, run);
    self.handsOffChain = next;
    return next;
  }

const PLACES_FROM_TALK = WORD_PLACE_IDS.filter(
  (id) => (WORD_PLACES[id] as WordPlace).fromTalk === true && id !== "heldForLater",
);

/**
 * Forgets every past exchange, wherever it is kept. One file that another program has open never
 * keeps the rest from being forgotten: each step is done, and what could not be is then named.
 * Those with an owner running here are written over by it once the file is free.
 */
export function forgetDaemonPastExchanges(
  self: DaemonRuntimeHost,
): Promise<ConversationsForgotten> {
  // First, as stopping her ends the turn of a job, which would then report what it had.
  self.wordPlaces.stopWork(EVERYTHING, PLACES_FROM_TALK);
  // Held till it is done: something that waits to be told would begin a turn meanwhile.
  const { brain } = self;
  const held = brain?.hold();
  const forget = async (): Promise<ConversationsForgotten> => {
    await held;
    return forgetExchangesNow(self);
  };
  // What she has read of them to tidy her memory would be written down after they are gone.
  const { memoryDreamer } = self;
  return (memoryDreamer ? memoryDreamer.whileStill(forget) : forget()).finally(() => brain?.release());
}

async function forgetExchangesNow(self: DaemonRuntimeHost): Promise<ConversationsForgotten> {
    const { brain } = self;
    const unfinished: { what: string; error: unknown; finishes: boolean }[] = [];
    const step = async (
      what: string,
      work: () => unknown,
      finishes = false,
    ): Promise<void> => {
      try {
        await work();
      } catch (error) {
        console.warn(`[daemon] ${what} could not be forgotten yet:`, error);
        unfinished.push({ what, error, finishes });
      }
    };
    const removeFiles = async (stem: string): Promise<void> => {
      if (!self.dataPath) return;
      await rm(join(self.dataPath, `${stem}.enc`), { force: true });
      await rm(join(self.dataPath, `${stem}.json`), { force: true });
    };
    const { learner, companionState } = self;
    await step(
      "the conversation",
      () =>
        brain
          ? brain.newConversation({ keepLoaded: true, forgetSaved: true })
          : removeFiles("conversation"),
      Boolean(brain),
    );
    await step(
      "her journal",
      () => (learner ? learner.clear() : removeFiles("journal")),
      Boolean(learner),
    );
    await step(
      "her sense of how things stand between you",
      () => (companionState ? companionState.forget() : removeFiles("companion-state")),
      Boolean(companionState),
    );
    await step("what she held for later", () => self.heldForLater?.forget());
    await step("the record of past exchanges", () => self.archive?.clear());
    self.traces.clear();
    self.awayTraces.clear();
    await self.traceFile.clear();
    await self.trainingSink.clear();
    // Then every place talk with her fills, looked through: what those above could not clear,
    // as a file was busy, is still there and is named.
    for (const { place, busy } of await self.wordPlaces.erase(EVERYTHING, PLACES_FROM_TALK)) {
      const { name } = WORD_PLACES[place];
      if (busy) unfinished.push({ what: name, error: new Error(`${name}: busy`), finishes: true });
    }
    let damagedNotes = 0;
    await step("older copies of all that", async () => {
      const copies = olderCopies(self.dataPath, () => self.encryptedStore, true);
      damagedNotes = (await copies.drop(EVERYTHING)).unopened ?? 0;
    });
    if (unfinished.length === 0) return { damagedNotes };
    const names = unfinished.map(({ what }) => what);
    const last = names.pop() ?? "";
    const list = names.length > 0 ? `${names.join(", ")} and ${last}` : last;
    throw new Error(
      unfinished.every(({ finishes }) => finishes)
        ? `Not everything is forgotten yet: ${list} could not be cleared, because the file cannot be opened right now (another program may be using it). The rest is gone, and this is finished as soon as the file is free. If you close Astra Navi before then, forget them again next time.`
        : `Not everything is forgotten yet: ${list} could not be cleared. The rest is gone. Try again in a moment.`,
      { cause: unfinished[0]?.error },
    );
  }

export async function quiesceDaemonForProfileReplace(self: DaemonRuntimeHost, options: { timeoutMs?: number } = {}): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const brain = self.brain;
    if (brain) {
      const quiet = await settledWithin(brain.hold({ closing: true }), timeoutMs);
      if (!quiet) {
        brain.release();
        throw new ProfileQuiesceError(
          "She is still in the middle of something and did not stop in time. Nothing was changed. Wait for her to finish, or stop what she is doing, and try again.",
          false,
        );
      }
    }
    // The restore seals a copy of everything it replaces with a key of this computer's.
    // It is made now if it never was: once the folder is frozen her store writes nothing.
    // (If it cannot be made the restore fails at its first copy, having replaced nothing.)
    const enc = self.encryptedStore;
    if (enc) {
      try {
        ensureLocalCopyKey(enc);
      } catch (error) {
        console.warn(
          "[daemon] the key for the copies a restore keeps could not be made:",
          error instanceof Error ? error.message : error,
        );
      }
    }
    const closed = await self.stopWithin(timeoutMs);
    freezeDataDir(
      self.dataPath,
      "a profile restore is replacing what is in it, and the app restarts to read it.",
    );
    if (!closed) {
      throw new ProfileQuiesceError(
        "She could not be shut down completely. Nothing was changed.",
        true,
      );
    }
  }

export function buildDaemonSubsystemContext(self: DaemonRuntimeHost): DaemonSubsystemContext {
    if (
      !self.store ||
      !self.memoryStore ||
      !self.recall ||
      !self.engine ||
      !self.modelRouter ||
      !self.dataRoutingPolicy ||
      !self.offlineCoordinator ||
      !self.brain ||
      !self.reach ||
      !self.mcpHub
    ) {
      throw new Error("AstraDaemon core services are not initialized yet.");
    }
    return {
      daemon: self as unknown as DaemonSubsystemContext["daemon"],
      config: self.config,
      encryptedStore: self.encryptedStore ?? undefined,
      store: self.store,
      memory: self.memoryStore,
      recall: self.recall,
      engine: self.engine,
      modelRouter: self.modelRouter,
      dataRoutingPolicy: self.dataRoutingPolicy,
      offlineCoordinator: self.offlineCoordinator,
      brain: self.brain,
      reach: self.reach,
      mcpHub: self.mcpHub,
      dataDir: self.dataPath,
      workspaceDir: self.getWorkspaceDir(),
    };
  }

export function registerDaemonSubsystem(self: DaemonRuntimeHost, name: string, hooks: SubsystemLifecycleHooks): void {
    if (!SUBSYSTEM_NAME_RE.test(name)) {
      throw new Error(`Invalid subsystem name "${name}".`);
    }
    if (self.subsystems.has(name)) {
      throw new Error(`Subsystem "${name}" is already registered.`);
    }
    const entry: RegisteredSubsystemEntry = { name, hooks, started: false };
    self.subsystems.set(name, entry);

    if (hooks.rpcHandlers) {
      for (const [method, fn] of Object.entries(hooks.rpcHandlers)) {
        const rpcName = method.includes(".") ? method : `${name}.${method}`;
        self.rpcTable.set(rpcName, (params, ctx) => fn(params, ctx));
      }
    }

    if (self.started && hooks.start) {
      void Promise.resolve()
        .then(() => hooks.start?.(self.buildSubsystemContext()))
        .then(() => {
          entry.started = true;
        })
        .catch((err) => {
          entry.lastError = err instanceof Error ? err.message : String(err);
        });
    }
  }

export async function invokeDaemonRpc(
  self: DaemonRuntimeHost,
    method: string,
    params: Record<string, unknown> = {},
    ctx: Partial<DaemonRpcContext> = {},
  ): Promise<unknown> {
    const handler = self.getRegisteredRpcHandler(method);
    if (!handler) {
      throw new Error(`Unknown daemon RPC method "${method}".`);
    }
    return handler(params, {
      emitEvent: ctx.emitEvent ?? (() => undefined),
      ...(ctx.principal ? { principal: ctx.principal } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(ctx.callClient ? { callClient: ctx.callClient } : {}),
    });
  }

export function syncDaemonVaultRagFromConfig(self: DaemonRuntimeHost): VaultRagIndex | undefined {
    const roots = self.config.value.wave2.vaultRoots;
    if (!roots.length || !self.environment) {
      self.vaultRagIndex = null;
      self.vaultRagRootsKey = "";
      self.vaultRagIndexing = null;
      self.hybridPipeline?.setVaultRag(undefined, []);
      self.recall?.setVaultRag(null);
      return undefined;
    }
    // Every config change comes through here: an index for the same folders is kept, not
    // rebuilt and read again from disk.
    const rootsKey = JSON.stringify(roots);
    if (self.vaultRagIndex && rootsKey === self.vaultRagRootsKey) return self.vaultRagIndex;
    self.vaultRagRootsKey = rootsKey;
    self.vaultRagIndex = new VaultRagIndex({
      approvedRoots: roots,
      policyContext: {
        workspace: self.environment.workspace,
        home: self.environment.home,
        privateDirs: self.herPrivateDirs(),
      },
      embedder: self.recall?.embedder ?? null,
      exclusionPolicy: self.memoryStore?.getExclusionPolicy() ?? undefined,
    });
    self.hybridPipeline?.setVaultRag(self.vaultRagIndex, roots);
    self.recall?.setVaultRag(self.vaultRagIndex);
    // A new index holds nothing until it has read the folders: read them now, in the
    // background, or searching the approved folders would find nothing.
    const index = self.vaultRagIndex;
    self.vaultRagIndexing = index.reindex().catch((error: unknown) => {
      self.uiBridge.onError?.("vault", error);
      return null;
    });
    return index;
  }

export async function reindexDaemonVault(self: DaemonRuntimeHost): Promise<VaultReindexStats | null> {
    const index = self.syncVaultRagFromConfig();
    if (!index) return null;
    await self.vaultRagIndexing;
    if (index !== self.vaultRagIndex) return self.reindexVault();
    const run = index.reindex();
    self.vaultRagIndexing = run.catch(() => null);
    return run;
  }

export function scheduleDaemonBgServices(self: DaemonRuntimeHost): void {
    scheduleDaemonBackgroundServices({
      safeModeBoot: self.safeModeBoot,
      options: self.options,
      uiBridge: self.uiBridge,
      timers: self.timers,
      isStarted: () => self.started,
      isStopping: () => self.stopping,
      getReach: () => self.reach,
      getMcpHub: () => self.mcpHub,
      activeMcpServers: () => self.activeMcpServers(),
      getStartupGuard: () => self.startupGuard,
      getReminders: () => self.reminders,
      getOrders: () => self.orders,
      getGameWatch: () => self.gameWatch,
      getAgendaWatch: () => self.agendaWatch,
      getBoard: () => self.board,
      getOsEventBus: () => self.osEventBus,
      getCallHushingMonitor: () => self.callHushingMonitor,
      getInitiative: () => self.initiative,
      getDailyRituals: () => self.dailyRituals,
      getOpenLoops: () => self.openLoops,
      getEpisodicGraph: () => self.episodicGraph,
      morningBriefing: () => self.morningBriefing(),
      syncDreamingTimer: () => self.syncDreamingTimer(),
      syncOfflineTimer: () => self.syncOfflineTimer(),
      setHealthyTimer: (t) => {
        self.healthyTimer = t;
      },
      setRitualsTimer: (t) => {
        self.ritualsTimer = t;
      },
    });
  }

export function startDaemonShipServices(self: DaemonRuntimeHost, workspace: string): void {
    const services = createShipServices({
      workspace,
      dataPath: self.dataPath,
      options: self.options,
      config: self.config,
      uiBridge: self.uiBridge,
      characterState: self.characterState,
      sequenceGuard: self.sequenceGuard,
      ambientContinuity: self.ambientContinuity,
      cloudCascade: self.cloudCascade,
      brainWarmUp: self.brainWarmUp,
      evolutionSdft: self.evolutionSdft,
      syncConnectors: self.syncConnectors,
      v5Handlers: self.v5Handlers,
      getBrain: () => self.brain,
      getEngine: () => self.engine,
      getStore: () => self.store,
      getEncryptedStore: () => self.encryptedStore,
      getMemoryStore: () => self.memoryStore,
      getEpisodicGraph: () => self.episodicGraph,
      getOsEventBus: () => self.osEventBus,
      getHeldForLater: () => self.heldForLater,
      getEnvironment: () => self.environment,
      getPlatformAdapter: () => self.platformAdapter,
      getAntiCheatGuard: () => self.antiCheatGuard,
      getResourceGovernor: () => self.resourceGovernor,
      getCompanionSenses: () => self.companionSenses,
      getProactiveTuning: () => self.proactiveTuning,
      getVisionSidecar: () => self.visionSidecar,
      getModelRouter: () => self.modelRouter,
      getOpenLoops: () => self.openLoops,
      getFleet: () => self.fleet,
      getReach: () => self.reach,
      getCalmFabric: () => self.calmFabric,
      getWorkspaceManager: () => self.workspaceManager,
      getIpcServer: () => self.ipcServer,
      getMissionInbox: () => self.missionInbox,
      getActions: () => self.actions,
      getSequenceGuard: () => self.getSequenceGuard(),
      herPrivateDirs: () => self.herPrivateDirs(),
      isLocked: () => self.isLocked(),
      isScreenLocked: () => self.screenLocked,
      getEffectiveInferenceLocality: () => self.getEffectiveInferenceLocality(),
      showNotice: (text) => self.showNotice(text),
      emitBrainEvent: (ev) => self.emitBrainEvent(ev),
      judgeMissionBoardStep: (step) => self.judgeMissionBoardStep(step),
      runHybridMissionStep: (step, signal) => self.runHybridMissionStep(step, signal),
      verifyHardwareApprovalGate: (cardId) =>
        self.v5Handlers.hardwareAuthConcierge.hasActiveHardwareApprovalOrUnlockedPolicy(cardId),
      proposeHybridMissionRecovery: (ctx, signal) => self.proposeHybridMissionRecovery(ctx, signal),
    });
    self.initiative = services.initiative;
    self.tacticalOfficer = services.tacticalOfficer;
    self.reminders = services.reminders;
    self.gameWatch = services.gameWatch;
    self.agenda = services.agenda;
    self.agendaWatch = services.agendaWatch;
    self.orders = services.orders;
    self.missions = services.missions;
    self.approvalDesk = services.approvalDesk;
    self.board = services.board;
    self.watchTimer = services.watchTimer;
  }

export function emitDaemonBrainEvent(self: DaemonRuntimeHost, event: BrainEvent): void {
    if (event.type === "status" && event.state === "thinking" && !event.initiated) {
      self.brainWarmUp.noteTurn();
    }
    self.uiBridge.onBrainEvent?.(event);
    for (const listener of self.brainEventListeners) {
      try {
        listener(event);
      } catch {
        // Isolate per-listener errors.
      }
    }
    self.reach?.onBrainEvent(event);
    self.ipcServer?.broadcastEvent("brain:event", event);
    if (
      event.type === "reply-end" ||
      event.type === "permission" ||
      event.type === "approval-budget-paused" ||
      (event.type === "status" && event.state === "idle") ||
      event.type === "error"
    ) {
      const taint = self.brain?.getContextTaintState();
      if (taint) {
        self.ipcServer?.broadcastEvent("chat:context-taint", {
          tainted: taint.readOutsideText || taint.visualTaint,
          ...taint,
        });
      }
    }
  }

export async function getDaemonHealth(self: DaemonRuntimeHost): Promise<{
    ok: boolean;
    pid: number;
    startedAt: string | null;
    uptimeMs: number;
    safeMode: boolean;
    offline: ReturnType<OfflineCoordinator["getState"]> | null;
    subsystems: Record<string, { ok: boolean; detail?: string }>;
  }> {
    const subs = await collectDaemonSubsystemHealth(self.subsystems);
    return {
      ok: self.started && !self.stopping,
      pid: process.pid,
      startedAt: self.startedAtMs ? new Date(self.startedAtMs).toISOString() : null,
      uptimeMs: self.startedAtMs ? Date.now() - self.startedAtMs : 0,
      safeMode: self.safeModeBoot.safeMode,
      offline: self.offlineCoordinator?.getState() ?? null,
      subsystems: subs,
    };
  }

export async function getDaemonStatus(self: DaemonRuntimeHost): Promise<{
    health: DaemonHealthReport;
    brain: Awaited<ReturnType<LocalEngine["brainInfo"]>> | null;
    routing: ReturnType<LocalEngine["routeSummary"]> | null;
    reach: Awaited<ReturnType<Reach["status"]>> | null;
    activeTasks: number;
    memoryCount: number;
    recall: RecallModelStatus | null;
    helperModels: HelperModelStatus[];
    workspaceDir: string;
    dataDir: string;
    socketPath: string | null;
    /**
     * Which engine writes her replies when they are made on this machine: her brain's server or
     * her built-in one, and whether the built-in one is standing in for a server that would not
     * start (G23). Null when her replies come from a server of his choosing.
     */
    localEngine: { answering: "llama-server" | "built-in"; standingIn: boolean } | null;
  }> {
    const [health, brainInfo, reachStatus] = await Promise.all([
      self.health(),
      self.engine ? self.engine.brainInfo() : Promise.resolve(null),
      self.reach ? self.reach.status().catch(() => null) : Promise.resolve(null),
    ]);
    return {
      health,
      brain: brainInfo,
      routing: self.engine?.routeSummary() ?? null,
      reach: reachStatus,
      activeTasks:
        (self.missions?.running ?? 0) +
        (self.research?.busy ? 1 : 0) +
        (self.board?.list().filter((m) => m.state === "running").length ?? 0) +
        (self.agentQueue?.listSync().filter((j) => j.state === "running").length ?? 0),
      memoryCount: self.memoryStore?.all().length ?? 0,
      recall: self.recall ? self.recallModelStatus() : null,
      helperModels: self.helperModelStatus(),
      workspaceDir: self.getWorkspaceDir(),
      dataDir: self.dataPath,
      socketPath: self.ipcServer?.socketPath ?? null,
      localEngine:
        self.engine === null || self.config.value.inference.provider !== "local"
          ? null
          : {
              answering:
                self.cloudCascade.getManagedLlamaServer() !== null ? "llama-server" : "built-in",
              standingIn: self.cloudCascade.isBuiltInEngineHeld(),
            },
    };
  }

export async function handleDaemonFastVoiceUtterance(
  self: DaemonRuntimeHost,
    utterance: string,
    options: {
      eosAtMs?: number;
      source?: MissionInboxSource;
      deviceName?: string;
      dryRun?: boolean;
      overReadOut?: boolean;
      onAudioFrame?: (frame: FastVoiceAudioFrame) => void;
      listApps?: () => Promise<DesktopApp[]>;
      openApp?: (id: string) => Promise<DesktopApp>;
    } = {},
  ): Promise<FastVoiceCommandResult> {
    return self.voiceAudio.handleFastVoiceUtterance(utterance, options);
  }

export async function sendDaemonChat(
  self: DaemonRuntimeHost,
    params: ChatSendInput,
    onEvent?: (event: string, params: unknown) => void,
  ): Promise<ChatSendResult> {
    return dispatchDaemonChat(
      {
        config: self.config,
        uiBridge: self.uiBridge,
        chatHold: self.chatHold,
        offMachineConsentedTargets: self.offMachineConsentedTargets,
        brainEventListeners: self.brainEventListeners,
        getBrain: () => self.brain,
        getEngine: () => self.engine,
        getModelRouter: () => self.modelRouter,
        getSpatialBinder: () => self.spatialBinder,
        getSafetyHandle: () => self.safetyHandle,
        getEnvironment: () => self.environment,
        getFastFollowUps: () => self.fastFollowUps,
        getIpcServer: () => self.ipcServer,
        getWorkspaceDir: () => self.getWorkspaceDir(),
        herPrivateDirs: () => self.herPrivateDirs(),
        describeModelOverrideLocality: (override) => self.describeModelOverrideLocality(override),
        routeLocality: (taskId) => self.routeLocality(taskId),
        handleFastVoiceUtterance: (utterance, options) =>
          self.handleFastVoiceUtterance(utterance, options),
        setLastTurnEndedAtMs: (ts) => {
          self.lastTurnEndedAtMs = ts;
        },
        enqueueChatTurn: (fn) => {
          self.evolutionSdft.cancelActiveOvernightRun("user chat started");
          const run = self.chatSendQueue.then(fn);
          self.chatSendQueue = run.then(
            () => undefined,
            () => undefined,
          );
          return run;
        },
      },
      params,
      onEvent,
    );
  }

export async function setDaemonSessionLocalOnlyLocked(
  self: DaemonRuntimeHost,
  locked: boolean,
): Promise<void> {
  const next = Boolean(locked);
  await persistPrivacyChoicesPatch(self.config, {
    sessionLocalOnlyLocked: next,
  });
  if (next) {
    self.offMachineConsentedTargets.clear();
    self.engine?.markSessionLocalOnly({ cloudOnly: false });
  } else {
    self.engine?.clearSessionLocalOnly();
  }
}

export function setDaemonWeatherAllowedPlaces(
  self: DaemonRuntimeHost,
  places: readonly string[],
): void {
  self.configuredWeatherPlaces = [
    ...new Set(
      places
        .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
        .map((p) => p.trim()),
    ),
  ];
}

export function getDaemonWeatherAllowedPlaces(self: DaemonRuntimeHost): readonly string[] {
  const opt = self.options.weatherAllowedPlaces;
  const fromOpt = typeof opt === "function" ? opt() : (opt ?? []);
  if (self.configuredWeatherPlaces.length === 0) return fromOpt;
  return [...new Set([...fromOpt, ...self.configuredWeatherPlaces])];
}

export function setDaemonAcousticEventLoop(
  self: DaemonRuntimeHost,
  loop: DaemonRuntimeHost["acousticEventLoop"],
): void {
  self.acousticEventLoop = loop;
  if (loop && self.config.value.handsOff) {
    loop.setHandsOff(true);
  }
}

export function setDaemonWorkspaceWorkflowHandles(
  self: DaemonRuntimeHost,
  handles: {
    workspaces: IsolatedWorkspaceManager;
    agentQueue: AgentQueueManager;
    recorder: WorkflowRecorder;
    runner: WorkflowRunner;
  } | null,
): void {
  self.workspaceManager = handles?.workspaces ?? null;
  self.missions?.setIsolatedWorkspace(self.workspaceManager);
  self.agentQueue = handles?.agentQueue ?? null;
  self.workflowRecorder = handles?.recorder ?? null;
  self.workflowRunner = handles?.runner ?? null;
}

export function getDaemonPluginPolicyContext(self: DaemonRuntimeHost): PolicyContext {
  return {
    workspace: self.getWorkspaceDir(),
    home: self.environment?.home ?? homedir(),
    privateDirs: self.herPrivateDirs(),
    handsOff: self.config.value.handsOff,
    sight: self.sight ?? undefined,
    sequenceGuard: self.sequenceGuard,
    pluginAction: (toolName) => self.pluginActionTraitsFor(toolName),
  };
}

export async function syncDaemonListenersFromConfig(self: DaemonRuntimeHost): Promise<void> {
  if (!self.ecosystemHandle) return;
  await self.ecosystemHandle.syncFromConfig(self.config.value);
}

export function getDaemonListenersStatus(self: DaemonRuntimeHost): ListenersRuntimeStatus {
  if (self.ecosystemHandle) {
    return self.ecosystemHandle.getListenersStatus();
  }
  return buildDefaultListenersStatus(self.config.value);
}

export function buildDaemonCoreRpcHandlersFromSelf(self: DaemonRuntimeHost, extraHandlers: Record<string, DaemonRpcHandler>): Record<string, DaemonRpcHandler> {
    return buildDaemonCoreRpcHandlers({
      uiBridge: self.uiBridge,
      isStarted: () => self.started,
      isStopping: () => self.stopping,
      getStartedAtMs: () => self.startedAtMs,
      isLocked: () => self.isLocked(),
      health: () => self.health(),
      status: () => self.status(),
      setHandsOff: (off) => self.setHandsOff(off),
      setPointerTakeover: (active) => self.setPointerTakeover(active),
      getOsEventBus: () => self.osEventBus,
      setP6Locked: (locked) => self.setP6Locked(locked),
      setAcousticScreenLocked: (locked) => {
        self.acousticEventLoop?.setScreenLocked?.(locked);
      },
      getAcousticClassifierStatus: () => self.getAcousticClassifierStatus(),
      setAcousticClassifierEnabled: (enabled) => self.setAcousticClassifierEnabled(enabled),
      stop: () => self.stop(),
      getIpcServer: () => self.ipcServer,
      getLessons: () => self.lessons,
      getPracticeRuns: () => self.getPracticeRuns(),
      companion: self.companion,
      chatHold: self.chatHold,
      brainWarmUp: self.brainWarmUp,
      watchSupervisor: self.watchSupervisor,
      cloudCascade: self.cloudCascade,
      agencyMission: self.agencyMission,
      pluginLifecycle: self.pluginLifecycle,
      voiceAudio: self.voiceAudio,
      v5Handlers: self.v5Handlers,
      syncConnectors: self.syncConnectors,
      configRecovery: self.configRecovery,
      evolutionSdft: self.evolutionSdft,
      buildWatch: self.buildWatch,
      theseTwo: self.theseTwo,
      extraHandlers: {
        ...buildEverydayRpcHandlers({
          getReminders: () => self.reminders,
          getStandingOrders: () => self.orders,
          getActionLog: () => self.actions,
          getSnapshotUndo: () =>
            self.brain?.getSafetyServices().snapshotUndo ?? self.safetyHandle?.snapshotUndo ?? null,
          getApprovalDesk: () => self.approvalDesk,
          getMemory: () => self.memoryStore,
          notesChanged: () => {
            void self.recall?.warm().catch(() => undefined);
            self.brain?.markInstructionsDirty();
          },
          verifyHardwareApprovalGate: (cardId) =>
            self.v5Handlers.hardwareAuthConcierge.hasActiveHardwareApprovalOrUnlockedPolicy(cardId),
          broadcast: (event, params) => self.ipcServer?.broadcastEvent(event, params),
        }),
        ...extraHandlers,
      },
    });
  }
