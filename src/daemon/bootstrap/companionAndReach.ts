import { join } from "node:path";
import { ActionTransactionRunner } from "../../core/actionTransaction.ts";
import type { AgendaWatch } from "../../core/agendaWatch.ts";
import type { AntiCheatBoundaryGuard } from "../../core/antiCheatGuard.ts";
import type { AttentionArbiter } from "../../core/attention.ts";
import { takeAwayMessage } from "../../core/awayMessage.ts";
import type { Brain } from "../../core/brain.ts";
import {
  attachCalmProactivityFabric,
  type CalmProactivityFabricHandle,
} from "../../core/calmProactivityFabric.ts";
import { CompanionSenses } from "../../core/companionSenses.ts";
import type { ConfigStore } from "../../core/config.ts";
import { SessionContinuityManager } from "../../core/continuity.ts";
import type { CrossDeviceDispatcher } from "../../core/crossDevice.ts";
import type { SafetySubsystemHandle } from "../../core/costAudit.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { LocalEngine } from "../../core/engine.ts";
import { FastFollowUps } from "../../core/fastFollowUps.ts";
import {
  FastVoiceTimerManager,
  warmFastVoiceEarcons,
  type FastVoiceCommandResult,
} from "../../core/fastVoiceCommands.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import { HandoffContinuityManager } from "../../core/handoffContinuity.ts";
import type { MayDownloadHelper, HelperModelKey } from "../../core/helperModels.ts";
import type { Initiative } from "../../core/initiative.ts";
import { probeVisionServerFlags } from "../../core/llamaServerBackend/visionServerFlags.ts";
import type { MemoryStore } from "../../core/memory.ts";
import type { ApprovalDesk } from "../../core/missionApproval.ts";
import {
  MissionInboxStore,
  setDefaultMissionInbox,
  type MissionInboxSource,
} from "../../core/missionInbox.ts";
import {
  pinnedMissionView,
  type AnsweredFrom,
  type MissionBoard,
} from "../../core/missionPlan.ts";
import type { MoodStateChannel } from "../../core/moodStream.ts";
import { NoticeWatch } from "../../core/notices.ts";
import type { OsContextEventBus } from "../../core/osEventBus.ts";
import { missionInboxFile, modelsDir, stationDir, voiceTimersFile } from "../../core/paths.ts";
import type { PlatformAdapter } from "../../core/platform/adapter.ts";
import { ProactiveTuningEngine, type ProactiveEmission } from "../../core/proactiveTuning.ts";
import { Reach } from "../../core/reach.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import type { RoutineWatch } from "../../core/routines.ts";
import type { BootStartStatus } from "../../core/safeMode.ts";
import { SemanticResolver } from "../../core/semanticBridge.ts";
import { SharedAttention } from "../../core/sharedAttention.ts";
import { Sight } from "../../core/sight.ts";
import { bundledCharacterPictures } from "../../core/station/characterPictures.ts";
import { tidyDeviceName } from "../../core/station.ts";
import type { MemorySyncBridge } from "../../core/sync/memorySyncBridge.ts";
import { forShow, type TraceKeeper } from "../../core/trace.ts";
import { createPhoneDuplexVoiceSynthesizer } from "../../core/voice/phoneDuplexBridge.ts";
import { LlamaVisionSidecar, type VisionDescriber } from "../../core/visionSidecar.ts";
import {
  createSidecarVisualGrounder,
  type HybridVisualGrounder,
  type LocalVisionSidecarGrounderAdapter,
} from "../../core/visualGrounder.ts";
import type { BrainEvent } from "../../shared/ipc.ts";
import {
  deriveSharedAttentionGazeSignal,
  type AmbientContinuityController,
} from "../handlers/ambientContinuityHandlers.ts";
import type { BrainWarmUp } from "../handlers/brainWarmUp.ts";
import type { BuildWatchHandlers } from "../handlers/buildWatchHandlers.ts";
import type { CloudCascadeController } from "../handlers/cloudCascadeHandlers.ts";
import type { RoomTwinController } from "../handlers/roomTwinHandlers.ts";
import type { SyncConnectorsController } from "../handlers/syncConnectorsHandlers.ts";
import type { VoiceAudioController } from "../handlers/voiceAudioHandlers.ts";
import type { WatchSupervisorHandlers } from "../handlers/watchSupervisorHandlers.ts";
import type { DaemonIpcServer } from "../ipcServer.ts";
import type { AstraDaemonOptions, DaemonUiBridge } from "../runtimeTypes.ts";

export interface CompanionAndReachDeps {
  dataPath: string;
  bundledRoot: string;
  appName: string;
  scratch: string;
  cachedTotalVramBytes: number | null;
  encryptedStore: EncryptedStore;
  config: ConfigStore;
  options: AstraDaemonOptions;
  uiBridge: DaemonUiBridge;
  safeModeBoot: BootStartStatus;
  moodChannel: MoodStateChannel;
  awayTraces: TraceKeeper;
  untilStopped: AbortController;
  syncingRecoveryIds: Set<string>;
  mayDownloadHelper: MayDownloadHelper;
  cloudCascade: CloudCascadeController;
  syncConnectors: SyncConnectorsController;
  ambientContinuity: AmbientContinuityController;
  buildWatch: BuildWatchHandlers;
  watchSupervisor: WatchSupervisorHandlers;
  voiceAudio: VoiceAudioController;
  brainWarmUp: Pick<BrainWarmUp, "soon">;
  roomTwin?: RoomTwinController;
  getBrain: () => Brain | null;
  getEngine: () => LocalEngine | null;
  getGameWatch: () => GameWatch | null;
  getResourceGovernor: () => ResourceGovernor | null;
  getPlatformAdapter: () => PlatformAdapter | null;
  getAntiCheatGuard: () => AntiCheatBoundaryGuard | null;
  getMemoryStore: () => MemoryStore | null;
  getOsEventBus: () => OsContextEventBus | null;
  getAttentionArbiter: () => AttentionArbiter | null;
  getApprovalDesk: () => ApprovalDesk | null;
  getBoard: () => MissionBoard | null;
  getInitiative: () => Initiative | null;
  getAgendaWatch: () => AgendaWatch | null;
  getRoutines: () => RoutineWatch | null;
  getSafetyHandle: () => SafetySubsystemHandle | null;
  getIpcServer: () => DaemonIpcServer | null;
  getCrossDeviceDispatcher: () => CrossDeviceDispatcher | null;
  getPreviousCalmFabric: () => CalmProactivityFabricHandle | null;
  getWorkspaceDir: () => string;
  isLocked: () => boolean;
  isScreenLocked: () => boolean;
  ensureSyncSubsystem: () => {
    engine: { nodeId: string; issueRevocationRecord(peerId: string, reason?: string): unknown };
    bridge: MemorySyncBridge;
  };
  noteHelperModelsNeeded: (what: string, keys: readonly HelperModelKey[]) => void;
  showNotice: (text: string) => void;
  emitBrainEvent: (event: BrainEvent) => void;
  handleProactiveEmission: (emission: ProactiveEmission) => void;
  handleFastVoiceUtterance: (
    utterance: string,
    options?: {
      eosAtMs?: number;
      source?: MissionInboxSource;
      deviceName?: string;
    },
  ) => Promise<FastVoiceCommandResult>;
}

export interface CompanionAndReachBundle {
  visionSidecar: LlamaVisionSidecar;
  visualGrounder: HybridVisualGrounder;
  actionTransactionRunner: ActionTransactionRunner;
  sight: Sight;
  noticeWatch: NoticeWatch;
  semanticResolver: SemanticResolver;
  continuity: SessionContinuityManager;
  handoffContinuity: HandoffContinuityManager;
  companionSenses: CompanionSenses;
  missionInbox: MissionInboxStore;
  sharedAttention: SharedAttention;
  proactiveTuning: ProactiveTuningEngine;
  calmFabric: CalmProactivityFabricHandle | null;
  fastVoiceTimers: FastVoiceTimerManager;
  fastFollowUps: FastFollowUps;
  reach: Reach;
}

export async function initializeCompanionAndReach(
  deps: CompanionAndReachDeps,
): Promise<CompanionAndReachBundle> {
  const {
    dataPath,
    bundledRoot,
    appName,
    scratch,
    cachedTotalVramBytes,
    encryptedStore,
    config,
    options,
    uiBridge,
  } = deps;
  let reach: Reach | null = null;

  // Pictures of the screen are kept in memory while they are read, where the system has a
  // folder for that (Linux: the tmpfs under $XDG_RUNTIME_DIR); elsewhere they go to the
  // user's cache folder for that moment, never to the data folder. Each is deleted once read.
  const sightDir = join(scratch, "sight");

  const visionSidecar = new LlamaVisionSidecar({
    modelsDir: modelsDir(dataPath),
    brainChoice: () => config.value.brain,
    totalVramBytes: () => deps.getEngine()?.knownTotalVramBytes() ?? cachedTotalVramBytes,
    enabled: () => config.value.sight.nativeVision,
    binaryPath: () => config.value.sight.llamaServerPath,
    endpoint: () => config.value.sight.visionEndpoint,
    extraBinDirs: [join(dataPath, "bin")],
    gpuBusy: () => (deps.getGameWatch()?.current()?.game ?? null) !== null,
    localModelLoaded: () => deps.getEngine()?.isLocalModelLoaded() ?? false,
    freeVramBytes: () => deps.getEngine()?.freeVramBytes() ?? Promise.resolve(null),
    resourceGovernor: deps.getResourceGovernor() ?? undefined,
    probeServerFlags: probeVisionServerFlags,
    beforeSpawn: async () => {
      if (!deps.getBrain()?.isTurnActive()) {
        await deps.getEngine()?.unload();
      }
    },
  });

  const unifiedVisionDescriber: VisionDescriber & LocalVisionSidecarGrounderAdapter = {
    describeImage: async (imagePng, descOpts) => {
      const managedLlama = deps.cloudCascade.getManagedLlamaServer();
      if (managedLlama?.status().unifiedVisionActive) {
        const unified = await managedLlama.describeImage(imagePng, descOpts);
        if (unified !== null) return unified;
      }
      return visionSidecar.describeImage(imagePng, descOpts);
    },
    describeFrameWindow: (frames, windowOpts) =>
      visionSidecar.describeFrameWindow(frames, windowOpts),
    unloadForGameMode: () => visionSidecar.unloadForGameMode(),
    status: () => {
      const managedStatus = deps.cloudCascade.getManagedLlamaServer()?.status();
      if (managedStatus?.unifiedVisionActive) {
        return {
          available: true,
          modelPath: managedStatus.modelPath,
          mmprojPath: managedStatus.mmprojPath,
          modelSource: "brain",
        };
      }
      return visionSidecar.status();
    },
    lastArbitrationDecision: () => visionSidecar.lastArbitrationDecision(),
    dispose: async () => {
      await visionSidecar.dispose();
    },
  };

  const resourceGovernor = deps.getResourceGovernor();
  const visualGrounder = createSidecarVisualGrounder({
    visionSidecar: unifiedVisionDescriber,
    ...(resourceGovernor ? { resourceGovernor } : {}),
    gpuBusy: () => (deps.getGameWatch()?.current()?.game ?? null) !== null,
    localModelLoaded: () => deps.getEngine()?.isLocalModelLoaded() ?? false,
    freeVramBytes: () => deps.getEngine()?.freeVramBytes() ?? Promise.resolve(null),
  });
  const actionTransactionRunner = new ActionTransactionRunner({
    trajectoryLogPath: join(dataPath, "action-trajectories.json"),
  });

  // The picture model is fetched only once the user allows it; until then a look gives the
  // text on the screen and says what describing it needs. A copy on disk is still used.
  const sight = new Sight(join(modelsDir(dataPath), "speech"), sightDir, {
    mayDownload: deps.mayDownloadHelper,
    onModelNeeded: (keys) => deps.noteHelperModelsNeeded("Describing the screen", keys),
    adapter: deps.getPlatformAdapter() ?? undefined,
    gpuBusy: () => (deps.getGameWatch()?.current()?.game ?? null) !== null,
    visionSidecar: unifiedVisionDescriber,
    resourceGovernor: resourceGovernor ?? undefined,
    visualGrounder,
  });

  const noticeWatch = new NoticeWatch({
    adapter: deps.getPlatformAdapter() ?? undefined,
    skip: () => config.value.notices.skip,
    ownNames: [appName, "Astra Navi", "astra-navi", "ai-chan"],
  });
  if (
    !options.noticeWatchConfig?.startManually &&
    !deps.safeModeBoot.safeMode &&
    config.value.notices.read
  ) {
    noticeWatch.start();
  }

  await uiBridge.rereadStationAccount?.();

  const semanticResolver = new SemanticResolver();

  // One ticket book & shared 4-device lease ledger: tickets, presence heartbeats, and
  // cross-device dismissals stay unified across AttentionArbiter, Station, and continuity.* RPCs.
  const sharedLedger = deps.getAttentionArbiter()?.getLeaseLedger();
  const continuity = new SessionContinuityManager({
    enabled: true,
    ...(sharedLedger ? { leaseLedger: sharedLedger } : {}),
  });
  const handoffContinuity = new HandoffContinuityManager({
    continuity,
    getPinnedMission: () => deps.getBoard()?.pinnedView() ?? null,
    getSessionPrivacy: () => {
      const privacy = deps.getBrain()?.getSessionPrivacyState();
      const taint = deps.getBrain()?.getContextTaintState();
      const cloudEgressBlocked =
        privacy?.cloudEgressBlocked ?? deps.getEngine()?.isSessionLocalOnly() === true;
      const lanOwnerHandoffBlocked =
        privacy?.lanOwnerHandoffBlocked ?? deps.getEngine()?.isLanOwnerHandoffBlocked() === true;
      const readOutsideText = privacy?.readOutsideText ?? taint?.readOutsideText === true;
      const visualTaint = privacy?.visualTaint ?? taint?.visualTaint === true;
      const audioTaint = privacy?.audioTaint === true;
      const contextPulseTaint = privacy?.contextPulseTaint === true;
      const exclusionPolicyHit = privacy?.exclusionPolicyHit === true;
      const tainted = Boolean(
        readOutsideText || visualTaint || audioTaint || contextPulseTaint || exclusionPolicyHit,
      );
      return {
        cloudEgressBlocked,
        lanOwnerHandoffBlocked,
        sessionReadLocalOnly: lanOwnerHandoffBlocked,
        tainted,
        readOutsideText,
        visualTaint,
        audioTaint,
        contextPulseTaint,
        exclusionPolicyHit,
      };
    },
  });

  let lastWelcomeBackHandledAt = "";
  const companionSenses = new CompanionSenses({
    doNotDisturb: () => config.value.doNotDisturb,
    inGame: () => deps.getGameWatch()?.current()?.game ?? null,
    getLockOnAway: () => config.value.presenceLockOnAway === true,
    skipApps: () => config.value.notices.skip,
    adapter: deps.getPlatformAdapter() ?? undefined,
    osEventBus: deps.getOsEventBus() ?? undefined,
    attentionArbiter: deps.getAttentionArbiter() ?? undefined,
    getQuietHours: () =>
      config.value.quietHours.enabled
        ? {
            startHour: config.value.quietHours.startHour,
            endHour: config.value.quietHours.endHour,
          }
        : null,
    brainAwake: () => deps.getEngine()?.isLoaded() ?? false,
    userAddress: () => config.value.character.userAddress,
    phraseWelcomeBack: async (ctx) => {
      const engine = deps.getEngine();
      if (!engine?.isLoaded() || engine.effectiveLocality?.().leavesMachine) {
        return null;
      }
      const address = config.value.character.userAddress.trim() || "Captain";
      const instructions =
        `Greet ${address} warmly in one short, natural sentence on their return (${ctx.timeOfDay}). ` +
        "Do not invent facts. Mention only the summary items provided.";
      const input = [
        ctx.awayMinutes !== null ? `Away for about ${ctx.awayMinutes} minutes.` : "",
        ctx.fallbackSummary,
      ]
        .filter(Boolean)
        .join(" ");
      return engine.sideQuestion(instructions, input, deps.untilStopped.signal);
    },
    getPendingApprovals: () => deps.getApprovalDesk()?.cards() ?? [],
    getMissionsSummary: () => {
      const pinned = deps.getBoard()?.pinnedView() ?? null;
      return {
        completed: pinned?.state === "completed" ? [pinned.title] : [],
        waiting:
          pinned &&
          (pinned.state === "awaiting_approval" ||
            pinned.state === "blocked" ||
            pinned.state === "planned")
            ? [pinned.title]
            : [],
        running: pinned?.state === "running" ? [pinned.title] : [],
        pinned,
      };
    },
    onDeliverNotifications: (_items, summary) => {
      deps.getInitiative()?.raise({
        kind: "alert",
        requested: false,
        outsideText: true,
        text: summary,
        plain: summary,
      });
    },
    onWelcomeBackEvent: (event) => {
      lastWelcomeBackHandledAt = event.briefing.at;
      deps.getInitiative()?.raise({
        kind: "briefing",
        requested: true,
        outsideText: event.outsideText,
        text: event.text,
        plain: event.plain,
      });
    },
    onWelcomeBack: (briefing) => {
      if (briefing.at === lastWelcomeBackHandledAt) return;
      deps.getInitiative()?.raise({
        kind: "briefing",
        requested: true,
        plainWhileAsleep: true,
        outsideText: true,
        text: briefing.summary,
        plain: briefing.summary,
      });
    },
    onMood: (mood, postureHint) => {
      deps.moodChannel.update(mood, postureHint);
    },
    onEvent: (event) => {
      if (event.type === "presence") {
        const state = event.payload["state"];
        if (state === "home" || state === "away") {
          void deps.ambientContinuity.onPhonePresenceTransition(state).catch(() => undefined);
        }
      }
    },
  });

  const missionInbox = new MissionInboxStore({
    file: missionInboxFile(dataPath),
    encryptedStore,
    snapshotUndo: () =>
      deps.getSafetyHandle()?.snapshotUndo ?? deps.getBrain()?.getSafetyServices().snapshotUndo,
    // Cuts speech and the brain turn only. Cancelling a mission is `stopMission`'s alone:
    // it knows who asked and its outcome is what the inbox reports, so a stop reaches the
    // board once and is credited to the right surface.
    onStopTask: (task) => {
      uiBridge.onVoiceStopSpeaking?.();
      deps.voiceAudio.interruptSpeaking();
      deps.getBrain()?.interrupt();
      return deps.watchSupervisor.onInboxStop(task);
    },
    onDecisionResolved: (decision, resolution) =>
      deps.watchSupervisor.onDecisionResolved(decision, resolution),
    stopMission: async (missionId, ctx) =>
      (await deps.getBoard()?.cancel(
        missionId,
        ctx.source === "phone"
          ? { from: "device", name: ctx.deviceName ?? "Phone" }
          : { from: "pc" },
      )) ?? "failed",
    rollbackMission: async (missionId) => (await deps.getBoard()?.rollback(missionId)) ?? false,
    // Says which case it was, so "refused" (a phone and a PC-only card) is never read as
    // "no longer open". With no desk, no card can be open on it.
    answerApproval: (approvalId, allowed, ctx) =>
      deps.getApprovalDesk()?.answer(
        approvalId,
        allowed,
        ctx.source === "phone"
          ? { from: "device", name: ctx.deviceName ?? "Phone" }
          : { from: "pc" },
      ) ?? "absent",
    onRecoveryDecided: async (proposal, decision, ctx) => {
      if (deps.syncingRecoveryIds.has(proposal.proposalId)) return { ok: true };
      const board = deps.getBoard();
      if (!board) {
        return {
          ok: false,
          reason: "Mission board is not initialized.",
          statusCode: 503,
        };
      }
      const by: AnsweredFrom =
        ctx.source === "phone"
          ? { from: "device", name: (ctx.deviceName ?? "Phone").slice(0, 60) }
          : { from: "pc" };
      deps.syncingRecoveryIds.add(proposal.proposalId);
      try {
        if (decision.allow) {
          const res = await board.approveRecoveryProposal(
            proposal.missionId,
            proposal.proposalId,
            by,
          );
          if (!res.ok) {
            const reason = res.reason ?? "Recovery proposal was not approved by the mission board.";
            const statusCode = /pc|pinned|remote/i.test(reason) ? 403 : 409;
            return { ok: false, reason, statusCode };
          }
        } else {
          const rejected = await board.rejectRecoveryProposal(
            proposal.missionId,
            proposal.proposalId,
            by,
          );
          if (!rejected) {
            const mission = board.get(proposal.missionId);
            const unpinnedRemote = by.from === "device" && mission && !mission.pinnedToDevices;
            return {
              ok: false,
              reason: unpinnedRemote
                ? "Only the PC or a pinned device may reject this recovery proposal."
                : "Recovery proposal is no longer pending on the mission board.",
              statusCode: unpinnedRemote ? 403 : 409,
            };
          }
        }
        const ipcServer = deps.getIpcServer();
        ipcServer?.broadcastEvent("mission:changed", {
          id: proposal.missionId,
          action: decision.allow ? "approveRecoveryProposal" : "rejectRecoveryProposal",
          proposalId: proposal.proposalId,
        });
        ipcServer?.broadcastEvent("presence:changed", {});
        return { ok: true };
      } finally {
        deps.syncingRecoveryIds.delete(proposal.proposalId);
      }
    },
  });
  await missionInbox.load();
  setDefaultMissionInbox(missionInbox);

  const sharedAttention = new SharedAttention({
    allowedWorkspaces: () => [deps.getWorkspaceDir()],
    ownPid: process.pid,
    ownApps: [appName, "astra-navi-desktop", "ai-chan-desktop"],
    exclusionPolicy: () => deps.getMemoryStore()?.getExclusionPolicy() ?? null,
    onChange: (state) => {
      const signal = deriveSharedAttentionGazeSignal(state, {
        handsOff: config.value.handsOff === true,
        locked: deps.isLocked() || deps.isScreenLocked(),
      });
      uiBridge.onSharedAttentionGaze?.(signal);
      deps.getIpcServer()?.broadcastEvent("shared-attention:gaze", signal);
    },
  });
  const proactiveTuning = new ProactiveTuningEngine({
    rulesFilePath: join(dataPath, "proactive-rules.json"),
    encryptedStore,
    isLocked: () => !encryptedStore.getKeyStatus().available,
    onEmit: (emission) => deps.handleProactiveEmission(emission),
    onPhoneAlert: (emission) => {
      reach?.recordAlert({
        title: emission.title,
        body: `${emission.summary} (${emission.reason})`,
      });
    },
  });
  if (!proactiveTuning.isLocked()) {
    await proactiveTuning.load();
  }
  let calmFabric: CalmProactivityFabricHandle | null = null;
  const initiative = deps.getInitiative();
  if (initiative) {
    deps.getPreviousCalmFabric()?.dispose();
    calmFabric = attachCalmProactivityFabric({
      initiative,
      attentionArbiter: deps.getAttentionArbiter(),
      osEventBus: deps.getOsEventBus(),
      proactiveTuning,
      agendaWatch: deps.getAgendaWatch(),
      routines: deps.getRoutines(),
      allowedBuildWorkspaces: [deps.getWorkspaceDir()],
      userAddress: () => config.value.character.userAddress,
      onPeripheralCue: (cue) => {
        uiBridge.onPeripheralCue?.(cue);
        deps.getIpcServer()?.broadcastEvent("proactivity:peripheral-cue", cue);
      },
    });
    if (config.value.handsOff) calmFabric.buildWatcher.pause();
  }

  const fastVoiceTimers = new FastVoiceTimerManager({
    file: voiceTimersFile(dataPath),
    encryptedStore,
    onExpired: (timer) => {
      const label =
        timer.label === "timer" ? "Your timer is done." : `Your ${timer.label} timer is done.`;
      deps.showNotice(label);
      deps.getInitiative()?.raise({
        kind: "reminder",
        requested: true,
        text: label,
        plain: label,
      });
    },
  });
  await fastVoiceTimers.start();
  // One memory of her last fast timer action for every route: a phone timer is edited at the PC.
  const fastFollowUps = new FastFollowUps();
  warmFastVoiceEarcons();

  const osEventBus = deps.getOsEventBus();
  reach = new Reach({
    config,
    sight,
    scriptDir: join(scratch, "scripts"),
    modelsCacheDir: join(modelsDir(dataPath), "speech"),
    mayDownloadHelper: deps.mayDownloadHelper,
    onHelperModelNeeded: (keys) =>
      deps.noteHelperModelsNeeded("Turning recorded sound into words", keys),
    handsScript: join(bundledRoot, "hands", "hands.py"),
    adapter: deps.getPlatformAdapter() ?? undefined,
    antiCheatGuard: deps.getAntiCheatGuard() ?? undefined,
    resourceGovernor: resourceGovernor ?? undefined,
    isGameActive: () => (deps.getGameWatch()?.current()?.game ?? null) !== null,
    onDeviceRevoked: (event) => {
      try {
        if (deps.syncConnectors.getSyncEngine() || config.value.wave2.lanPeers.length > 0) {
          const { engine } = deps.ensureSyncSubsystem();
          if (event.deviceId && event.deviceId !== engine.nodeId) {
            engine.issueRevocationRecord(event.deviceId, event.reason);
          }
        }
      } catch {
        // Best-effort peer revocation gossip when sync is initialized.
      }
    },
    ownApps: [appName, "astra-navi-desktop", "ai-chan-desktop"],
    stationDir: stationDir(dataPath),
    encryptedStore,
    ...(options.stationOptions ? { stationOptions: options.stationOptions } : {}),
    phoneAppFile: join(bundledRoot, "phone-app", "build", "astra-navi.apk"),
    callsUser: () => config.value.character.userAddress,
    characterPictures: () =>
      bundledCharacterPictures({
        bundledRoot,
        dataDir: dataPath,
        characterBundle: config.value.characterBundle,
      }),
    semanticResolver,
    ...(osEventBus ? { osEventBus } : {}),
    visualGrounder,
    actionTransactionRunner,
    onNotice: (text, plain, seen) =>
      deps.getInitiative()?.raise({
        kind: "alert",
        requested: false,
        outsideText: true,
        ...(seen ? { seenOnScreen: [seen] } : {}),
        text,
        plain,
      }),
    onAwayMessage: (text, device, awayOpts) => {
      const brain = deps.getBrain();
      const taken = takeAwayMessage(
        brain,
        text,
        () => uiBridge.onVoiceSpeak?.(text, device.name),
        awayOpts,
      );
      // His phone turn reached the brain (no fast command took it): the memory no longer follows.
      if (taken && brain?.isDryRunMode() !== true) fastFollowUps.clear();
      return taken;
    },
    onAwayTyping: () => deps.brainWarmUp.soon(),
    onAwayStop: () => {
      uiBridge.onAwayStop?.();
      deps.getBrain()?.interrupt();
      uiBridge.onVoiceStopSpeaking?.();
      deps.voiceAudio.getDuplexCoordinator().resolveTask({
        action: "keep_reflex",
        reason: "phone-away-stop",
      });
    },
    synthesizeVoiceReply: createPhoneDuplexVoiceSynthesizer({
      getCoordinator: () => deps.voiceAudio.getDuplexCoordinator(),
      getLanguage: () => config.value.language,
    }),
    onStationChanged: () => uiBridge.onPresenceChanged?.(),
    continuity,
    handoffContinuity,
    crossDevice: () => deps.getCrossDeviceDispatcher(),
    companionSenses,
    moodChannel: deps.moodChannel,
    ...(deps.roomTwin
      ? {
          roomTwinAr: {
            getSpatialObjectPins: async () => {
              if (deps.isLocked()) return [];
              const rt = deps.roomTwin;
              if (!rt) return [];
              const twin = rt.getTwin();
              if (!twin.isEnabled || twin.isTamperLatched) return [];
              const objs = await twin.listObjects({ limit: 64 }).catch(() => []);
              rt.getStereoArSession().projectSpatialObjectPins(objs);
              return objs.map((obj) => ({
                objectId: obj.id,
                label: obj.objectLabel,
                roomZone: obj.roomZone,
                worldCenter: obj.center,
                confidence: obj.confidence,
              }));
            },
            ingestAnchorTelemetry: async (input) => {
              if (deps.isLocked()) {
                return {
                  ok: false,
                  status: 423,
                  code: "VAULT_LOCKED",
                  message: "Vault is locked; Stereo AR anchor telemetry rejected fail-closed.",
                };
              }
              const rt = deps.roomTwin;
              if (!rt) {
                return {
                  ok: false,
                  status: 503,
                  code: "ROOM_TWIN_AR_UNAVAILABLE",
                  message: "Room Digital Twin & Stereo AR controller unavailable.",
                };
              }
              try {
                const updated = rt.getStereoArSession().ingestExternalAnchorTelemetry(input);
                return { ok: true, anchor: updated.anchor, stereo: updated.stereo };
              } catch (err) {
                return {
                  ok: false,
                  status: 400,
                  code: "INVALID_ANCHOR_TELEMETRY",
                  message: err instanceof Error ? err.message : String(err),
                };
              }
            },
          },
        }
      : {}),
    getMemorySyncBridge: () => {
      try {
        return deps.ensureSyncSubsystem().bridge;
      } catch {
        return deps.syncConnectors.getSyncBridge();
      }
    },
    approvals: {
      cards: () => deps.getApprovalDesk()?.cards() ?? [],
      allCards: () => deps.getApprovalDesk()?.allCards() ?? [],
      answer: (id, allowed, device) =>
        deps.getApprovalDesk()?.answerFromDevice(id, allowed, tidyDeviceName(device.name)) ?? false,
    },
    pinnedMission: {
      current: () => deps.getBoard()?.pinnedView() ?? null,
      steer: async (missionId, note, device) => {
        const updated = await deps.getBoard()?.steer(missionId, note, {
          from: "device",
          name: tidyDeviceName(device.name),
        });
        return updated ? pinnedMissionView(updated) : null;
      },
      stop: (missionId, device) =>
        deps.getBoard()?.cancelPinned(missionId, {
          from: "device",
          name: tidyDeviceName(device.name),
        }) ?? Promise.resolve(false),
    },
    missionInbox: {
      snapshot: () => missionInbox.snapshot(),
      whereWereWe: (taskId) => missionInbox.whereWereWe(taskId),
      act: async (req, device) =>
        missionInbox.act(req, {
          source: "phone",
          deviceName: tidyDeviceName(device.name),
        }),
      subscribe: (listener) => missionInbox.subscribe(listener),
    },
    onFastVoiceCommand: async ({ transcript, device, eosAtMs }) => {
      const fast = await deps.handleFastVoiceUtterance(transcript, {
        eosAtMs,
        source: "phone",
        deviceName: tidyDeviceName(device.name),
      });
      if (!fast.matched) return { matched: false };
      return {
        matched: true,
        ok: fast.ok,
        reply: fast.reply,
        earcon: fast.earcon,
        telemetry: fast.telemetry,
      };
    },
    traces: () => forShow(deps.awayTraces.list()),
    onResetAsked: (device) => {
      const notice =
        uiBridge.noteResetAsked?.(device) ?? `Device "${device.name}" asked to reset pairing.`;
      deps.showNotice(notice);
      uiBridge.onResetAsked?.(notice);
    },
    onTalkAllowed: (watch, by) => {
      deps.showNotice(
        `"${tidyDeviceName(watch.name)}" may talk to me now: that was allowed on "${tidyDeviceName(by.name)}". You can end it in Settings, under Phone & devices.`,
      );
    },
    onProblem: (message) => {
      uiBridge.onError?.("reach", message);
      deps.emitBrainEvent({ type: "caution", message });
    },
  });

  return {
    visionSidecar,
    visualGrounder,
    actionTransactionRunner,
    sight,
    noticeWatch,
    semanticResolver,
    continuity,
    handoffContinuity,
    companionSenses,
    missionInbox,
    sharedAttention,
    proactiveTuning,
    calmFabric,
    fastVoiceTimers,
    fastFollowUps,
    reach,
  };
}
