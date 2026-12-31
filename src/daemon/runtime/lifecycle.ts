import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AntiCheatBoundaryGuard } from "../../core/antiCheatGuard.ts";
import { gameOnCard as cardGameOnCard } from "../../core/cardWatch.ts";
import { shouldPromptRecoveryKey } from "../../core/keyRecovery.ts";
import { CONFIG_SEALED_FILE } from "../../core/sealedConfig.ts";
import { SealedConfigFile } from "../../core/sealedConfigFile.ts";
import { establishSealedSince, folderWasSealed } from "../../core/sealedSince.ts";
import { DataRoutingPolicy } from "../../core/dataRoutingPolicy.ts";
import {
  dropOldClockTimes,
  EncryptedStore,
  KeyUnavailableError,
  RECOVERY_KEY_PENDING_NOTICE,
} from "../../core/encryptedStore.ts";
import { detectEnvironment } from "../../core/environment.ts";
import { EpisodicGraph } from "../../core/episodic.ts";
import { ExclusionPolicy } from "../../core/exclusionPolicy.ts";
import { Fleet } from "../../core/fleet.ts";
import { McpHub } from "../../core/mcpClient.ts";
import { McpLockfileStore, mcpLockfilePath } from "../../core/mcpLockfile.ts";
import { MemoryStore } from "../../core/memory.ts";
import { MemoryDreamer } from "../../core/memoryDreamer.ts";
import { getDefaultMissionInbox, setDefaultMissionInbox } from "../../core/missionInbox.ts";
import { readPersistedPrivacyChoices } from "../../core/privacyLifecycle.ts";
import { hasRoutableNetworkInterface, OfflineCoordinator } from "../../core/offlineCoordinator.ts";
import {
  fleetDir,
  memoryFile,
  searchCountFile,
} from "../../core/paths.ts";
import { endLeftHelpers } from "../../core/helperLifeline.ts";
import { createPlatformAdapter } from "../../core/platform/adapter.ts";
import { XdgDesktopPortalAdapter } from "../../core/platform/xdgPortal.ts";
import {
  getLastMixedRestoreWarning,
  recoverInterruptedProfileRestore,
  sealPreRestoreBackups,
} from "../../core/profileBackup.ts";
import { createAccessibilitySwitch, stopAccessibilitySwitch } from "../../core/accessibilitySwitch.ts";
import { StartupGuard } from "../../core/safeMode.ts";
import { SearchBudget } from "../../core/searchBudget.ts";
import { resolveDefaultEncryptedStoreOptions } from "../../core/secrets.ts";
import { CompiledSkillStore } from "../../core/skillCompiler.ts";
import { defaultSkillSearchRoots } from "../../core/skillMdLoader.ts";
import { dataWasSetAside, openImportedSkillRecordAtStart } from "../../core/importedSkillRecord.ts";
import { openTransientDirs } from "../../core/transientDirs.ts";
import { legacyDaemonTokenFile, resolveLocalIpcPrincipal } from "../ipcServer.ts";
import { sealLegacyKeysAndState } from "../sealLegacyKeys.ts";

import { settledWithin } from "../abortableWaits.ts";
import { bootHybridAndSubsystems, createDaemonBrain } from "../bootstrap/brainAndSubsystems.ts";
import { initializeBridgeAndWeb } from "../bootstrap/bridgeAndWeb.ts";
import { initializeCompanionAndReach } from "../bootstrap/companionAndReach.ts";
import {
  bootCompanionMemoryStores,
  bootHardwareAndEngine,
} from "../bootstrap/hardwareAndMemoryBoot.ts";
import { bootOsEventBusAndRouter } from "../bootstrap/ipcAndPlatformBoot.ts";
import type { DaemonRuntimeHost } from "./types.ts";

const CONVERSATION_SAVE_WAIT_MS = 3_000;
/** An undo at work comes to a stop between two files; a very large one may take longer. */
const UNDO_STOP_WAIT_MS = 2_000;

export async function startAstraDaemon(self: DaemonRuntimeHost): Promise<void> {
    if (self.started) return;
    // A stop while she is still starting: her.db is then not opened (`openHerStore`).
    const starting = new AbortController();
    self.startAbandon = starting;
    // A start after a stop: its background work may run again.
    if (self.untilStopped.signal.aborted) self.untilStopped = new AbortController();
    self.startedAtMs = Date.now();
    await self.clearLegacyReadableFiles();
    // Nothing of the moment is kept under the data folder: this instance gets folders of its
    // own outside it, and what a crash left in those is cleared while it runs (what it left
    // itself before a restart, here). Decided before anything
    // is opened: when there is no such place, she does not start, and nothing falls back to
    // the data folder.
    const transient =
      self.transient ??
      (await openTransientDirs(self.dataPath, {
        runtimeDir: self.options.runtimeDirOverride,
        cacheDir: self.options.cacheDirOverride,
        instanceId: self.transientInstanceId,
        ...(self.options.transientHeartbeatMs !== undefined
          ? { heartbeatMs: self.options.transientHeartbeatMs }
          : {}),
      }));
    self.transient = transient;

    // Looked at before her key is opened, which may write: whether her data was sealed here
    // before decides which plain files are hers (`establishSealedSince` below).
    const sealedBefore = folderWasSealed(self.dataPath);
    const encryptedStore =
      self.options.encryptedStore ??
      self.encryptedStore ??
      new EncryptedStore(
        resolveDefaultEncryptedStoreOptions({
          dataDir: self.dataPath,
          keyring: self.options.keyring,
          secretBackend: self.options.secretBackend,
          passphrase: self.options.encryptionPassphrase,
        }),
      );
    try {
      encryptedStore.verifyKeyAccess();
      self.lockedError = null;
    } catch (error) {
      if (error instanceof KeyUnavailableError) {
        self.lockedError = error;
        await self.loadConfigWhileLocked(error);
        if (self.options.serveIpcWhileLocked && self.options.startIpcServer !== false) {
          const localPrincipal = self.options.principal?.trim() || resolveLocalIpcPrincipal();
          await self.ensureIpcServerStarted(localPrincipal);
          return;
        }
      }
      throw error;
    }
    // Before anything of hers is read or re-sealed: roll back any profile restore interrupted mid-flight.
    await recoverInterruptedProfileRestore(self.dataPath, { encryptedStore }).catch(
      (error: unknown) => {
        const warning = getLastMixedRestoreWarning(self.dataPath);
        const detail = warning?.failedFiles.length
          ? ` Affected files: ${warning.failedFiles.join(", ")}.`
          : "";
        console.warn("[daemon] could not recover interrupted profile restore:", error);
        self.uiBridge.onError?.(
          "restoreMixedState",
          warning ? `${warning.reason}${detail}` : error,
        );
      },
    );
    // Before anything of hers is read or re-sealed: which plain files at the names of her sealed
    // ones are hers (left by an older version when her data was first sealed). No other is read.
    establishSealedSince(encryptedStore, { sealedBefore });
    // Passphrase stores from before key slots: re-seal once so each start costs one scrypt.
    await encryptedStore.upgradeLegacyKeyMaterial();
    self.encryptedStore = encryptedStore;
    // What an older version set aside said, in its name, when it did: not any more.
    await dropOldClockTimes(encryptedStore).catch((error: unknown) => {
      console.warn(
        "[daemon] an older name could not be replaced; the next start tries again:",
        error,
      );
    });
    // Her settings, reply records and training examples are sealed like the rest of her.
    const sealedConfig = new SealedConfigFile(encryptedStore);
    // Settings files that were not valid are kept to be looked at; nothing runs on them. A
    // damaged copy is moved aside here, so it stops neither this start nor a key change.
    await sealedConfig.setAsideUnopenedRejected().catch((error: unknown) => {
      console.warn(
        "[daemon] could not move a damaged config-rejected.enc aside:",
        error instanceof Error ? error.message : error,
      );
    });
    self.config.useSealedStorage(sealedConfig);
    await self.config.load();
    if (self.config.locked) {
      // The key opened, yet config.enc did not. Starting on the defaults would look like a
      // new install and save them over her settings at the first change, so nothing starts.
      self.encryptedStore = null;
      throw new Error(
        `Her settings (${CONFIG_SEALED_FILE}) could not be opened, though her data is unlocked. Nothing was changed. Restore a profile backup, or move ${CONFIG_SEALED_FILE} out of the data folder to start on the built-in settings.`,
      );
    }
    // Hydrate persisted explicit user privacy choices now that sealed config.enc is loaded.
    self.v5Handlers.visionVpi.hydratePrivacyChoices();
    self.v5Handlers.reachyMini.hydratePrivacyChoices();
    self.buildWatch.hydratePrivacyChoices();
    // (A readable copy of the settings that an older version's restore left under
    // pre-restore-backups is sealed further down with everything else there:
    // `sealPreRestoreBackups`.)
    await self.traceFile.useEncryptedStore(encryptedStore);
    await self.trainingSink.useEncryptedStore(encryptedStore);

    self.startupGuard = new StartupGuard(self.dataPath, 2);
    self.safeModeBoot = await self.startupGuard.recordBootStart();
    if (self.safeModeBoot.safeMode && self.safeModeBoot.reason) {
      self.uiBridge.onError?.("safeMode", self.safeModeBoot.reason);
    }

    self.config.onChange = () => {
      if (self.config.value.handsOff) {
        void self.pauseActiveQueueJobs("hands-off enabled");
        void self.v5Handlers.visionVpi.onHandsOffChanged(true).catch(() => undefined);
      } else {
        void self.v5Handlers.visionVpi.onHandsOffChanged(false).catch(() => undefined);
      }
      if (readPersistedPrivacyChoices(self.config).sessionLocalOnlyLocked) {
        self.engine?.markSessionLocalOnly({ cloudOnly: false });
      }
      self.syncDreamingTimer();
      const emb = self.getStageEmbodimentConfig();
      self.uiBridge.onStageEmbodimentChanged?.(emb);
      self.ipcServer?.broadcastEvent("stage:embodiment-config", emb);
      self.uiBridge.onPresenceChanged?.();
      self.theseTwo.syncKeepSwitch();
    };
    if (!self.config.value.firstMetAt) {
      await self.config.update({ firstMetAt: new Date().toISOString() });
    }

    const store = await self.openHerStore(encryptedStore, starting.signal);
    if (self.startAbandon === starting) self.startAbandon = null;
    self.store = store;
    self.episodicGraph = new EpisodicGraph(store);

    const memory = new MemoryStore(memoryFile(self.dataPath), store, { encryptedStore });
    try {
      await memory.load();
    } catch (error) {
      self.episodicGraph = null;
      store.close();
      self.store = null;
      self.encryptedStore = null;
      throw error;
    }
    self.memoryStore = memory;
    await self.syncConnectors.bindMemoryStore(memory);
    self.memoryDreamer = new MemoryDreamer({
      memory,
      db: store,
      episodic: self.episodicGraph,
      openLoops: () => self.openLoops,
      memoryOs: () => self.syncConnectors.getMemoryOsIfUnlocked(),
      dreaming3: () => self.v5Handlers.dreaming3Pcc.getDreaming3Manager(),
      immutableEvaluatorGate: () => self.v5Handlers.dreaming3Pcc.getImmutableEvaluatorGate(),
    });

    // Which skills were imported, sealed: a note beside one that goes missing must not make
    // it trusted. Filled in from the notes there are, each start: an import made by an older
    // version, and skills moved out of the data folder before her data was unlocked. Where
    // what was recorded cannot be shown (the record is gone though one was kept, or a
    // restore asks for it), every skill there is now is recorded as imported. A record that
    // does not open is left as it is (every skill is untrusted meanwhile).
    self.importedSkillRecord = await openImportedSkillRecordAtStart({
      enc: encryptedStore,
      roots: defaultSkillSearchRoots({ workspaceDir: self.getWorkspaceDir() }),
      keptBefore:
        self.config.value.importedSkillRecordKept || (await dataWasSetAside(self.dataPath)),
    });
    if (!self.importedSkillRecord.missing && !self.config.value.importedSkillRecordKept) {
      await self.config.update({ importedSkillRecordKept: true });
    }

    // Older restores left readable copies of what they replaced in pre-restore-backups.
    await sealPreRestoreBackups(self.dataPath, encryptedStore).then(
      ({ failed }) => {
        if (failed > 0) {
          console.warn(
            `[daemon] ${failed} older pre-restore copies could not be sealed; the next start tries again.`,
          );
        }
      },
      (error: unknown) => {
        console.warn(
          `[daemon] older pre-restore copies could not be sealed: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
    await memory.finishForgetting();

    self.compiledSkills = new CompiledSkillStore(join(self.dataPath, "compiled-skills.json"), {
      encryptedStore,
    });
    await self.compiledSkills.load();
    await self.evolutionSdft.initSkillEvolution();

    // Her folder holds her readable files (the Deck Log, reports): made here, the user's alone.
    await mkdir(self.workspacePath, { recursive: true, mode: 0o700 });
    self.environment = await detectEnvironment(self.workspacePath);

    const scratch = transient.scratch;

    self.portal = new XdgDesktopPortalAdapter();
    self.antiCheatGuard = new AntiCheatBoundaryGuard();
    self.platformAdapter = createPlatformAdapter({
      scriptDir: join(scratch, "scripts"),
      handsScript: join(self.bundledRoot, "hands", "hands.py"),
      winScriptPath: join(self.bundledRoot, "hands", "win_hands.ps1"),
      portal: self.portal,
      companionOverlay: self.uiBridge ? self.options.companionOverlay : undefined,
      antiCheatGuard: self.antiCheatGuard,
      accessibilitySwitch: (self.accessibilitySwitch = await createAccessibilitySwitch(self.dataPath)),
    });
    self.theseTwo.start();

    self.dataRoutingPolicy = new DataRoutingPolicy({
      home: self.environment.home,
      workspace: self.environment.workspace,
      rules: self.config.value.routing.rules,
      policyContext: {
        workspace: self.environment.workspace,
        home: self.environment.home,
        privateDirs: self.herPrivateDirs(),
      },
    });
    self.offlineCoordinator = new OfflineCoordinator({
      outboxFile: join(self.dataPath, "offline-outbox.json"),
      encryptedStore,
      forcedOffline: self.config.value.offline.forced,
      autoDetect: self.config.value.offline.autoDetect,
      initialOnline: self.config.value.offline.autoDetect
        ? hasRoutableNetworkInterface(self.options.networkInterfaces)
        : true,
      probeConnectivity: () => self.probeConnectivityNow(),
      onReplayJob: (job) => self.handleOfflineReplayJob(job),
      onStateChange: (state) => {
        self.ipcServer?.broadcastEvent("offline:state", state);
        self.noteOfflineState(state);
      },
    });
    await self.offlineCoordinator.load();
    if (self.config.value.offline.autoDetect) {
      self.offlineCoordinator.refreshFromNetworkInterfaces(self.options.networkInterfaces);
    }
    // Started offline: remote MCP servers are not connected below, and wait in the outbox.
    self.noteOfflineState(self.offlineCoordinator.getState());
    await self.cloudCascade.awaitOfflineDeferral();

    // The user's own rules are sealed with the rest of her; if they do not open she does not
    // start, rather than go on with fewer exclusions than the user set.
    const exclusionPolicy = new ExclusionPolicy({
      home: self.environment.home,
      workspace: self.environment.workspace,
      dataDir: self.dataPath,
      encryptedStore,
    });
    memory.setExclusionPolicy(exclusionPolicy);

    const osBoot = await bootOsEventBusAndRouter({
      dataPath: self.dataPath,
      options: self.options,
      config: self.config,
      uiBridge: self.uiBridge,
      environment: self.environment,
      encryptedStore,
      exclusionPolicy,
      platformAdapter: self.platformAdapter,
      episodicGraph: self.episodicGraph,
      dataRoutingPolicy: self.dataRoutingPolicy,
      offlineCoordinator: self.offlineCoordinator,
      modelCallGate: self.modelCallGate,
      ambientContinuity: self.ambientContinuity,
      turnHooks: self.turnHooks,
      characterState: self.characterState,
      moodChannel: self.moodChannel,
      getReach: () => self.reach,
      getGameWatch: () => self.gameWatch,
      getIpcServer: () => self.ipcServer,
      getBoard: () => self.board,
      getHandoffContinuity: () => self.handoffContinuity,
      isLocked: () => self.isLocked(),
      setP6Locked: (locked) => self.setP6Locked(locked),
      clearOffMachineSessionConsent: () => self.clearOffMachineSessionConsent(),
      getLastFocusCompanyActive: () => self.lastFocusCompanyActive,
      setLastFocusCompanyActive: (active) => {
        self.lastFocusCompanyActive = active;
      },
      disconnectPreviousCharacterState: () => {
        self.disconnectCharacterState?.();
      },
      onProactivityLiveReaction: (reaction) => {
        self.v5Handlers.proactivityV7.recordLiveReaction({ reaction });
      },
    });
    self.osEventBus = osBoot.osEventBus;
    self.callHushingMonitor = osBoot.callHushingMonitor;
    self.interruptionTelemetry = osBoot.interruptionTelemetry;
    self.attentionArbiter = osBoot.attentionArbiter;
    self.heldForLater = osBoot.heldForLater;
    self.osEventBusFocusUnsub = osBoot.osEventBusFocusUnsub;
    self.episodicOsBusUnsub = osBoot.episodicOsBusUnsub;
    self.modelRouter = osBoot.modelRouter;
    self.modelRouter.setClusterFailoverController(self.v5Handlers.homeCluster.getFailoverController());
    self.modelRouter.setHomeClusterFabric(self.v5Handlers.homeCluster.getFabric());
    self.modelRouter.setTb5RdmaBridge(self.v5Handlers.homeCluster.getTb5RdmaBridge());
    self.disconnectCharacterState = osBoot.disconnectCharacterState;

    const gameOnCard = (): Promise<string | null> =>
      self.platformAdapter
        ? self.platformAdapter.gameDetector.activeFullscreenGame()
        : cardGameOnCard();

    const hwBoot = await bootHardwareAndEngine({
      dataPath: self.dataPath,
      options: self.options,
      config: self.config,
      uiBridge: self.uiBridge,
      environment: self.environment,
      encryptedStore,
      exclusionPolicy,
      dataRoutingPolicy: self.dataRoutingPolicy,
      offlineCoordinator: self.offlineCoordinator,
      modelRouter: self.modelRouter,
      modelCallGate: self.modelCallGate,
      turnHooks: self.turnHooks,
      lessonChecks: self.lessonChecks(),
      v5Handlers: self.v5Handlers,
      gameOnCard,
      getEngine: () => self.engine,
      getResourceGovernor: () => self.resourceGovernor,
      getEncryptedStore: () => self.encryptedStore,
      getBrain: () => self.brain,
      getVisionSidecar: () => self.visionSidecar,
      getCostAudit: () =>
        self.safetyHandle?.costAudit ?? self.brain?.getSafetyServices().costAudit ?? null,
      getIpcServer: () => self.ipcServer,
      getHardwareHydrationPromise: () => self.hardwareHydrationPromise,
      setHardwareHydrationPromise: (p) => {
        self.hardwareHydrationPromise = p;
      },
      onHardwareMeasured: () => {
        // "auto" can name its model from now on. Not under a reply or a model already loading.
        if (self.engine?.isLocalModelLoadingOrLoaded() || self.brain?.isTurnActive()) return;
        self.registerProvidersFromConfig(self.config.value);
      },
    });
    const { cachedTotalVramBytes } = hwBoot;
    self.resourceGovernor = hwBoot.resourceGovernor;
    self.v5Handlers.reachyMini.syncRuntimeHooks();
    self.cloudProfileCard = hwBoot.cloudProfileCard;
    self.lessons = hwBoot.lessons;
    self.communityKeyStore = hwBoot.communityKeyStore;
    self.engine = hwBoot.engine;
    if (readPersistedPrivacyChoices(self.config).sessionLocalOnlyLocked) {
      self.engine.markSessionLocalOnly({ cloudOnly: false });
    }
    self.customBrainManager = hwBoot.customBrainManager;

    self.registerProvidersFromConfig(self.config.value);
    for (const [taskId, binding] of Object.entries(self.config.value.routing.bindings)) {
      self.bindFromConfig(self.modelRouter, taskId, binding);
    }
    self.syncPhase2RoutingFromConfig(self.config.value);

    self.startShipServices(self.environment.workspace);

    const thinker = self.engine;
    const memBoot = await bootCompanionMemoryStores({
      dataPath: self.dataPath,
      config: self.config,
      environment: self.environment,
      store,
      memory,
      episodicGraph: self.episodicGraph,
      encryptedStore,
      exclusionPolicy,
      resourceGovernor: self.resourceGovernor,
      thinker,
      turnHooks: self.turnHooks,
      evolutionSdft: self.evolutionSdft,
      syncConnectors: self.syncConnectors,
      v5Handlers: self.v5Handlers,
      onLearned: (learned) => void self.noticeRoutines(learned),
      onArchiveLoadError: () => {
        self.episodicGraph = null;
        self.memoryStore = null;
        store.close();
        self.store = null;
        self.encryptedStore = null;
      },
    });
    self.routines = memBoot.routines;
    self.companionState = memBoot.companionState;
    self.openLoops = memBoot.openLoops;
    self.dailyRituals = memBoot.dailyRituals;
    self.stories = memBoot.stories;
    self.semanticCache = memBoot.semanticCache;
    self.embedder = memBoot.embedder;
    self.recall = memBoot.recall;
    self.recall.setCmiGate(self.v5Handlers.causalGround.getLedger().cmiGate);
    await self.v5Handlers.causalGround.getLedger().hydrateIfPersisted().catch(() => undefined);
    await self.v5Handlers.sel4Edge.getSupervisor().hydrateIfPersisted().catch(() => undefined);
    self.voiceAudio
      .getDuplexCoordinator()
      .setDualHeadPartition(self.v5Handlers.omniShadow.getDualHeadPartition());
    await self.v5Handlers.omniShadow.hydrateIfPersisted().catch(() => undefined);
    await self.v5Handlers.roomTwin.hydrateIfPersisted().catch(() => undefined);
    await self.v5Handlers.roboticsSafety.getBridge().hydrateIfPersisted().catch(() => undefined);
    self.learner = memBoot.learner;
    self.archive = memBoot.archive;
    self.memoryDreamer = memBoot.memoryDreamer;
    self.actions = memBoot.actions;
    const companionReach = await initializeCompanionAndReach({
      dataPath: self.dataPath,
      bundledRoot: self.bundledRoot,
      appName: self.appName,
      scratch,
      cachedTotalVramBytes,
      encryptedStore,
      config: self.config,
      options: self.options,
      uiBridge: self.uiBridge,
      safeModeBoot: self.safeModeBoot,
      moodChannel: self.moodChannel,
      awayTraces: self.awayTraces,
      untilStopped: self.untilStopped,
      syncingRecoveryIds: self.syncingRecoveryIds,
      mayDownloadHelper: self.mayDownloadHelper,
      cloudCascade: self.cloudCascade,
      syncConnectors: self.syncConnectors,
      ambientContinuity: self.ambientContinuity,
      buildWatch: self.buildWatch,
      watchSupervisor: self.watchSupervisor,
      voiceAudio: self.voiceAudio,
      brainWarmUp: self.brainWarmUp,
      roomTwin: self.v5Handlers.roomTwin,
      getBrain: () => self.brain,
      getEngine: () => self.engine,
      getGameWatch: () => self.gameWatch,
      getResourceGovernor: () => self.resourceGovernor,
      getPlatformAdapter: () => self.platformAdapter,
      getAntiCheatGuard: () => self.antiCheatGuard,
      getMemoryStore: () => self.memoryStore,
      getOsEventBus: () => self.osEventBus,
      getAttentionArbiter: () => self.attentionArbiter,
      getApprovalDesk: () => self.approvalDesk,
      getBoard: () => self.board,
      getInitiative: () => self.initiative,
      getAgendaWatch: () => self.agendaWatch,
      getRoutines: () => self.routines,
      getSafetyHandle: () => self.safetyHandle,
      getIpcServer: () => self.ipcServer,
      getCrossDeviceDispatcher: () => self.crossDeviceDispatcher,
      getPreviousCalmFabric: () => self.calmFabric,
      getWorkspaceDir: () => self.getWorkspaceDir(),
      isLocked: () => self.isLocked(),
      isScreenLocked: () => self.screenLocked,
      ensureSyncSubsystem: () => self.ensureSyncSubsystem(),
      noteHelperModelsNeeded: (what, keys) => self.noteHelperModelsNeeded(what, keys),
      showNotice: (text) => self.showNotice(text),
      emitBrainEvent: (ev) => self.emitBrainEvent(ev),
      handleProactiveEmission: (emission) => self.handleProactiveEmission(emission),
      handleFastVoiceUtterance: (utterance, opts) => self.handleFastVoiceUtterance(utterance, opts),
    });
    self.visionSidecar = companionReach.visionSidecar;
    self.visualGrounder = companionReach.visualGrounder;
    self.actionTransactionRunner = companionReach.actionTransactionRunner;
    self.sight = companionReach.sight;
    self.noticeWatch = companionReach.noticeWatch;
    self.semanticResolver = companionReach.semanticResolver;
    self.continuity = companionReach.continuity;
    self.handoffContinuity = companionReach.handoffContinuity;
    self.companionSenses = companionReach.companionSenses;
    self.missionInbox = companionReach.missionInbox;
    self.sharedAttention = companionReach.sharedAttention;
    self.proactiveTuning = companionReach.proactiveTuning;
    self.calmFabric = companionReach.calmFabric;
    self.fastVoiceTimers = companionReach.fastVoiceTimers;
    self.fastFollowUps = companionReach.fastFollowUps;
    self.reach = companionReach.reach;
    await self.v5Handlers.a2aFleet.hydrateIfPersisted().catch(() => undefined);
    await self.ambientContinuity.reconcilePersistedBuildTasks();
    await self.buildWatch.start();
    if (self.buildWatch.isOwnerPaused()) {
      self.calmFabric?.buildWatcher.pause();
    }
    await self.watchSupervisor.start();

    self.searchBudget = new SearchBudget(
      searchCountFile(self.dataPath),
      () => self.config.value.search.braveMonthlyLimit,
      undefined,
      encryptedStore,
    );
    await self.searchBudget.load();

    const hasPhoneLink = self.environment.commands.has("kdeconnect-cli");
    self.uiBridge.setPhoneLink?.(hasPhoneLink);

    // Her SSH keys are sealed (fleet-<id>.enc); `ssh` is handed them in files written for the
    // length of one call to a private folder outside the data folder (see Fleet).
    self.fleet = new Fleet({
      dir: fleetDir(self.dataPath),
      encryptedStore,
      machines: () => self.config.value.fleet.machines,
      userAddress: () => self.config.value.character.userAddress,
    });
    await sealLegacyKeysAndState(self.dataPath, encryptedStore, self.fleet);
    // The tools each MCP server was first seen with are pinned in the data folder, sealed,
    // so a server that changes them is refused after a restart too, not pinned afresh.
    self.mcpLockfileStore = new McpLockfileStore({
      filePath: mcpLockfilePath(self.dataPath),
      encryptedStore: self.encryptedStore,
    });
    self.mcpHub = new McpHub({
      lockfile: self.mcpLockfileStore,
      sequenceGuard: self.sequenceGuard,
    });
    self.uiBridge.setCanAskPassword?.(
      self.environment.commands.has("kdialog") || self.environment.commands.has("zenity"),
    );
    void self.uiBridge.detectFirewall?.();

    const bridgeWeb = await initializeBridgeAndWeb({
      dataPath: self.dataPath,
      workspacePath: self.workspacePath,
      config: self.config,
      options: self.options,
      uiBridge: self.uiBridge,
      environment: self.environment,
      memory,
      store,
      encryptedStore,
      exclusionPolicy,
      thinker,
      actions: self.actions,
      sequenceGuard: self.sequenceGuard,
      getSearchBudget: () => self.searchBudget,
      getOfflineCoordinator: () => self.offlineCoordinator,
      getInitiative: () => self.initiative,
      getPlatformAdapter: () => self.platformAdapter,
      getGameWatch: () => self.gameWatch,
      getAntiCheatGuard: () => self.antiCheatGuard,
      getMcpHub: () => self.mcpHub,
      getMemoryStore: () => self.memoryStore,
      getImportedSkillRecord: () => self.importedSkillRecord,
      getOsEventBus: () => self.osEventBus,
      getBrain: () => self.brain,
      getIpcServer: () => self.ipcServer,
      getWorkspaceDir: () => self.getWorkspaceDir(),
      herPrivateDirs: () => self.herPrivateDirs(),
      connectorStatesFromConfig: (cfg) => self.connectorStatesFromConfig(cfg),
      persistConnectorStatesToConfig: (states) => self.persistConnectorStatesToConfig(states),
      syncPluginsFromConfig: () => self.syncPluginsFromConfig(),
      confirmBrowserStepUp: (req) => self.confirmBrowserStepUp(req),
    });
    const { webSearch, webRead } = bridgeWeb;
    self.research = bridgeWeb.research;
    self.screenTimeline = bridgeWeb.screenTimeline;
    self.connectorManager = bridgeWeb.connectorManager;
    self.skillLoader = bridgeWeb.skillLoader;
    self.windowsAgentPlatform = bridgeWeb.windowsAgentPlatform;
    self.ideBridgeServer = bridgeWeb.ideBridgeServer;
    self.ideBridgeRedaction = bridgeWeb.ideBridgeRedaction;
    self.semanticBridgeStack = bridgeWeb.semanticBridgeStack;
    self.mcpSemanticBridge = bridgeWeb.mcpSemanticBridge;
    self.backgroundBrowserHands = bridgeWeb.backgroundBrowserHands;
    self.contextPulse = bridgeWeb.contextPulse;

    self.options.brainOverrides?.onServicesReady?.({
      agenda: self.agenda,
      agendaWatch: self.agendaWatch,
      gameWatch: self.gameWatch,
      initiative: self.initiative,
      noticeWatch: self.noticeWatch,
    });

    const localPrincipal = self.options.principal?.trim() || resolveLocalIpcPrincipal();

    self.brain = createDaemonBrain({
      daemon: self as unknown as Parameters<typeof createDaemonBrain>[0]["daemon"],
      dataPath: self.dataPath,
      appName: self.appName,
      scratch,
      transient: self.transient,
      localPrincipal,
      hasPhoneLink,
      options: self.options,
      uiBridge: self.uiBridge,
      environment: self.environment,
      memory,
      encryptedStore,
      exclusionPolicy,
      mcpSemanticBridge: self.mcpSemanticBridge,
      agencyMission: self.agencyMission,
      pluginLifecycle: self.pluginLifecycle,
      watchSupervisor: self.watchSupervisor,
      theseTwo: self.theseTwo,
      offMachineConsentedTargets: self.offMachineConsentedTargets,
      traceFile: self.traceFile,
      trainingSink: self.trainingSink,
      herPrivateDirs: () => self.herPrivateDirs(),
      emitBrainEvent: (ev) => self.emitBrainEvent(ev),
      webSearch,
      webRead,
    });
    self.v5Handlers.reachyMini.syncRuntimeHooks();

    await bootHybridAndSubsystems({
      daemon: self as unknown as Parameters<typeof createDaemonBrain>[0]["daemon"],
      dataPath: self.dataPath,
      options: self.options,
      uiBridge: self.uiBridge,
      environment: self.environment,
      encryptedStore,
      exclusionPolicy,
      modelCallGate: self.modelCallGate,
      pluginLifecycle: self.pluginLifecycle,
      voiceAudio: self.voiceAudio,
      subsystems: self.subsystems,
      continuity: self.continuity,
      syncVaultRagFromConfig: () => self.syncVaultRagFromConfig(),
      hybridCloudTarget: (taskId) => self.hybridCloudTarget(taskId),
      emitBrainEvent: (ev) => self.emitBrainEvent(ev),
      buildSubsystemContext: () => self.buildSubsystemContext(),
      setHybridPipeline: (pipeline) => {
        self.hybridPipeline = pipeline;
      },
      setSafetyHandle: (handle) => {
        self.safetyHandle = handle;
      },
      setEcosystemHandle: (handle) => {
        self.ecosystemHandle = handle;
      },
      setSpatialBinder: (binder) => {
        self.spatialBinder = binder;
      },
      setGuidedCoach: (coach) => {
        self.guidedCoach = coach;
      },
    });

    // The socket opens last: a request over it can start a turn that leaves the machine, and
    // until the safety subsystem has started no cost audit is attached to record it. If the
    // socket was already bound while locked (`serveIpcWhileLocked`), reuse it seamlessly.
    if (self.options.startIpcServer !== false) {
      try {
        await self.ensureIpcServerStarted(localPrincipal);
        self.ipcServer?.getBinaryAudioPlane()?.setHandsOff(self.config.value.handsOff);
      } catch (err) {
        self.ipcServer = null;
        // Subsystems are running by now: stop them with the rest, not only the store.
        await self.stop().catch(() => undefined);
        throw err;
      }
    }
    // Key-free: started detached or as a service, this goes to a log, never a terminal.
    // Gated via shouldPromptRecoveryKey() so an empty Day-1 data dir never nags prematurely.
    if (
      shouldPromptRecoveryKey(self.hasSavedUserData(), {
        recoveryKeyPending: encryptedStore.isRecoveryKeyPending(),
      })
    ) {
      console.warn(`[daemon] ${RECOVERY_KEY_PENDING_NOTICE}`);
    }
    // Versions before this one kept the session token in the data folder. It is no use to
    // anyone now (this run has its own, kept elsewhere), so it is not left lying there.
    const legacyToken = legacyDaemonTokenFile(self.dataPath);
    if (resolve(self.options.tokenFile ?? "") !== resolve(legacyToken)) {
      await rm(legacyToken, { force: true }).catch(() => undefined);
    }
    // What a crash left in the folder `ssh` is handed her keys in is cleared. Here, and not
    // earlier: a second daemon on the same data folder is refused by the IPC start above, and
    // must not first delete the files a call of the running one is using.
    await rm(Fleet.scratchFor(encryptedStore).path, { recursive: true, force: true }).catch(
      () => undefined,
    );

    // A model server that a crash left gives the graphics card back, whatever brain she has now.
    void endLeftHelpers();

    // Before anything new is said or written up. Here, as only one daemon has the folder by now.
    await self.brain?.finishForgetsLeft();

    // Started before the background services: the idle dreaming and connectivity timers
    // start only on a started daemon, so with this after them, ones the user turned on in an
    // earlier session never ran after a restart.
    self.started = true;
    if (self.config.value.tacticalOfficer.enabled && self.tacticalOfficer) {
      await self.tacticalOfficer.applyConfig(self.config.value.tacticalOfficer).catch(() => undefined);
    }
    if (self.config.value.windowsAgentPlatform.enabled && self.windowsAgentPlatform) {
      await self.windowsAgentPlatform.syncFromConfig().catch(() => undefined);
    }
    if (!self.options.skipBackgroundTimers) {
      self.scheduleBackgroundServices();
    }
  }

export async function stopAstraDaemonWithin(self: DaemonRuntimeHost, timeoutMs: number): Promise<boolean> {
    if (self.stopping) return false;
    self.stopping = true;
    // A start that has not yet opened her.db (waiting for it, say) does not open it.
    self.startAbandon?.abort();
    // Commands her background checks started (the battery's PowerShell, say) end now.
    self.untilStopped.abort();
    // Thousands of notes can still be waiting for their vectors: the next start goes on with them.
    self.recall?.stop();
    // Her hands first, at once: nothing acts on the desktop while the rest closes, and their
    // worker (win_hands.ps1 -Serve on Windows, a PowerShell) is let go however long the rest
    // takes. Last in the closing below, a closing that ran past its time on a busy Windows PC
    // returned from stop() with that worker still running. If they cannot be let go, the stop
    // says it did not finish, but the rest of her still closes: her database left open as well
    // would be worse. Their helper leaving (Linux) is waited for last, within the stop's time.
    const hands = self.platformAdapter;
    self.platformAdapter = null;
    let handsHeld = false;
    let handsGone: void | Promise<void> = undefined;
    try {
      handsGone = hands?.dispose?.();
    } catch (error) {
      handsHeld = true;
      self.uiBridge.onError?.("daemon:stop:hands", error);
    }
    // An undo goes no further than the file it has in hand; the next press goes on from there.
    const copies =
      self.brain?.getSafetyServices().snapshotUndo ?? self.safetyHandle?.snapshotUndo ?? null;
    const undoStopped = settledWithin(copies?.stopUndoing() ?? Promise.resolve(), UNDO_STOP_WAIT_MS);
    self.theseTwo.stop(); // his marks go, and the kept switch hold before the switch stops

    for (const timer of self.timers) clearTimeout(timer);
    self.timers.length = 0;

    if (self.healthyTimer) {
      clearTimeout(self.healthyTimer);
      self.healthyTimer = null;
    }
    // Her voice and ears too, before the first wait: what is waiting to be heard is not heard.
    const { voiceClosed, earsClosed } = self.voiceAudio.beginClose();
    await self.startupGuard?.markBootHealthy().catch(() => undefined);

    if (self.watchTimer) {
      clearInterval(self.watchTimer);
      self.watchTimer = null;
    }
    if (self.dreamingTimer) {
      clearInterval(self.dreamingTimer);
      self.dreamingTimer = null;
    }
    if (self.offlineTimer) {
      clearInterval(self.offlineTimer);
      self.offlineTimer = null;
    }
    if (self.ritualsTimer) {
      clearInterval(self.ritualsTimer);
      self.ritualsTimer = null;
    }
    self.osEventBusFocusUnsub?.();
    self.osEventBusFocusUnsub = null;
    self.episodicOsBusUnsub?.();
    self.episodicOsBusUnsub = null;
    self.lastFocusCompanyActive = false;
    await self.wordPlaces.stop();
    await self.heldForLater?.stop();
    self.heldForLater = null;
    self.calmFabric?.dispose();
    self.calmFabric = null;
    self.attentionArbiter?.dispose();
    self.attentionArbiter = null;
    await self.interruptionTelemetry?.flush().catch(() => undefined);
    self.interruptionTelemetry = null;
    self.callHushingMonitor?.dispose();
    self.callHushingMonitor = null;
    self.osEventBus?.dispose();
    self.osEventBus = null;
    self.memoryDreamer = null;
    self.skillLoader = null;
    self.importedSkillRecord = null;
    await self.syncConnectors.flushPendingMemoryOsSync().catch(() => undefined);
    self.syncConnectors.resetSyncHandles();
    self.vaultRagIndex = null;
    self.vaultRagRootsKey = "";
    self.vaultRagIndexing = null;
    self.reminders?.stop();
    self.fastVoiceTimers?.stop();
    self.orders?.dispose();
    self.noticeWatch?.dispose();
    self.agendaWatch?.stop();
    await self.v5Handlers.roomProtocols.dispose().catch(() => undefined);
    self.evolutionSdft.cancelActiveOvernightRun("daemon stopping");
    await self.v5Handlers.reachyMini.dispose().catch(() => undefined);
    await self.v5Handlers.a2aFleet.dispose().catch(() => undefined);
    await self.v5Handlers.subWorkerCow.dispose().catch(() => undefined);
    await self.v5Handlers.visionVpi.dispose().catch(() => undefined);
    await self.v5Handlers.whiteBoxProbes.dispose().catch(() => undefined);
    void self.sight?.rest();

    const closing = (async () => {
      // Her conversation first: the reply being written is stopped, and it and every save her
      // replies queued are written before anything that can be slow to close. A quit gives this
      // closing 5 s and then the app exits. Saved last, as it was, behind an MCP server that
      // would not exit, the reply he quit during and his message that started it were lost.
      // Bounded on its own, so a reply that will not end or a disk that will not write cannot
      // keep the rest of her from closing.
      const talking = self.brain;
      if (talking) {
        const waitMs = self.options.conversationSaveWaitMs ?? CONVERSATION_SAVE_WAIT_MS;
        if (!(await settledWithin(talking.hold({ closing: true }), waitMs))) {
          console.warn(
            `[daemon] Her conversation was still being saved after ${waitMs} ms. The rest of her closes now, and her last replies may not be kept.`,
          );
        }
      }

      await undoStopped;

      // Her background jobs from here on, beside the rest: a worker that an earlier run left
      // behind is only found while the workspaces, one of the subsystems, are still attached.
      const jobsStopped = self.missions?.stopAll().catch(() => undefined);

      // Stop registered subsystems in reverse registration order.
      const reversed = [...self.subsystems.values()].reverse();
      for (const sub of reversed) {
        if (!sub.started || !sub.hooks.stop) continue;
        try {
          await sub.hooks.stop(self.buildSubsystemContext());
        } catch (err) {
          self.uiBridge.onError?.(`subsystem:${sub.name}:stop`, err);
        }
        sub.started = false;
      }

      await self.ipcServer?.stop().catch(() => undefined);
      self.ipcServer = null;

      await self.buildWatch.stop().catch(() => undefined);
      await self.ambientContinuity.stop().catch(() => undefined);
      await self.watchSupervisor.stop().catch(() => undefined);
      self.evolutionSdft.reset();
      self.disconnectCharacterState?.();
      self.disconnectCharacterState = null;
      self.sharedAttention = null;
      await self.proactiveTuning?.flush().catch(() => undefined);
      self.proactiveTuning = null;
      self.handoffContinuity = null;
      await self.reach?.dispose().catch(() => undefined);
      await self.fastVoiceTimers?.flush().catch(() => undefined);
      await self.missionInbox?.flush().catch(() => undefined);
      if (getDefaultMissionInbox() === self.missionInbox) {
        setDefaultMissionInbox(null);
      }
      await self.visionSidecar?.dispose().catch(() => undefined);
      self.visionSidecar = null;
      await self.onnxSpanVerifier?.dispose().catch(() => undefined);
      self.onnxSpanVerifier = null;
      self.visualGrounder = null;
      self.actionTransactionRunner = null;
      await self.cloudCascade.disposeManagedLlamaServer();
      self.cloudProfileCard = null;
      self.lessons = null;
      self.communityKeyStore = null;
      await self.embedder?.dispose().catch(() => undefined);
      self.embedder = null;
      await self.resourceGovernor?.dispose().catch(() => undefined);
      self.resourceGovernor = null;
      self.customBrainManager = null;
      self.companionState?.dispose();
      await self.companionState?.flush().catch(() => undefined);
      self.companionState = null;
      await self.dailyRituals?.flush().catch(() => undefined);
      self.dailyRituals = null;
      await self.stories?.store.flush().catch(() => undefined);
      self.stories = null;
      self.semanticCache = null;
      await self.openLoops?.flush().catch(() => undefined);
      self.openLoops = null;
      self.contextPulse?.dispose();
      self.contextPulse = null;
      self.acousticEventLoop?.stop?.();
      await Promise.resolve(self.acousticEventLoop?.dispose?.()).catch(() => undefined);
      self.acousticEventLoop = null;
      await self.backgroundBrowserHands?.dispose().catch(() => undefined);
      self.backgroundBrowserHands = null;
      self.semanticBridgeStack?.dispose();
      self.semanticBridgeStack = null;
      await self.ideBridgeServer?.stop().catch(() => undefined);
      self.ideBridgeServer = null;
      self.ideBridgeRedaction = null;
      await self.windowsAgentPlatform?.dispose().catch(() => undefined);
      self.windowsAgentPlatform = null;
      self.mcpSemanticBridge = null;
      await self.mcpHub?.closeAll().catch(() => undefined);
      self.mcpHub = null;
      self.mcpLockfileStore = null;
      // Hands a start still under way made after the stop began (let go above otherwise).
      const lateHandsGone = self.platformAdapter?.dispose?.();
      self.platformAdapter = null;
      await self.searchBudget?.flush().catch(() => undefined);
      await self.tacticalOfficer?.stop().catch(() => undefined);
      self.tacticalOfficer = null;
      self.initiative?.dispose();
      await self.gameWatch?.stop().catch(() => undefined);
      await jobsStopped;
      await self.board?.dispose().catch(() => undefined);
      await self.research?.stopAll().catch(() => undefined);
      await self.actions?.flush().catch(() => undefined);
      await Promise.allSettled([self.traceFile.whenWritten(), self.trainingSink.whenWritten()]);

      const closingBrain = self.brain;
      self.brain = null;
      self.safetyHandle = null;
      self.ecosystemHandle = null;
      await self.guidedCoach?.dispose().catch(() => undefined);
      self.guidedCoach = null;
      self.practiceRuns = null;
      self.spatialBinder = null;
      self.semanticResolver = null;
      await closingBrain?.dispose().catch(() => undefined);
      await self.pluginLifecycle.dispose();
      self.v5Handlers.memoryV7.releaseLockedCaches();
      self.v5Handlers.proactivityV7.releaseLockedCaches();
      self.v5Handlers.spatialMemory.releaseLockedCaches();
      self.v5Handlers.executionEngine.releaseLockedCaches();
      self.v5Handlers.durableHtn.releaseLockedCaches();
      self.v5Handlers.flourishing.releaseLockedCaches();
      self.v5Handlers.whiteBoxProbes.releaseLockedCaches();
      self.v5Handlers.vharness.releaseLockedCaches();
      self.v5Handlers.projectLoraDgm.releaseLockedCaches();
      await self.v5Handlers.causalGround.flushPersistence().catch(() => undefined);
      self.v5Handlers.causalGround.releaseLockedCaches();
      self.v5Handlers.sel4Edge.releaseLockedCaches();
      self.v5Handlers.omniShadow.releaseLockedCaches();
      self.v5Handlers.roomTwin.releaseLockedCaches();
      self.v5Handlers.roboticsSafety.releaseLockedCaches();
      await self.v5Handlers.homeCluster.dispose().catch(() => undefined);
      await self.v5Handlers.realtimeReflex.dispose().catch(() => undefined);
      await self.v5Handlers.vharness.dispose().catch(() => undefined);
      await self.v5Handlers.projectLoraDgm.dispose().catch(() => undefined);
      await self.v5Handlers.sel4Edge.dispose().catch(() => undefined);
      await self.v5Handlers.roboticsSafety.dispose().catch(() => undefined);
      await self.screenTimeline?.stop().catch(() => undefined);
      self.screenTimeline = null;
      self.connectorManager = null;
      await self.reminders?.flush().catch(() => undefined);
      await self.config.whenSaved().catch(() => undefined);
      self.store?.close();
      self.store = null;
      self.encryptedStore = null;
      await voiceClosed;
      await earsClosed;
      await Promise.all([handsGone, lateHandsGone]);
      await stopAccessibilitySwitch(self.accessibilitySwitch); // last, after her hands
    })();

    let brokeOff = false;
    const inTime = await settledWithin(
      closing.catch((error: unknown) => {
        brokeOff = true;
        self.uiBridge.onError?.("daemon:stop", error);
      }),
      timeoutMs,
    );

    // Whatever was still in her transient folders goes with her.
    const transient = self.transient;
    self.transient = null;
    await transient?.release().catch(() => undefined);

    self.started = false;
    self.stopping = false;
    return inTime && !brokeOff && !handsHeld;
  }
