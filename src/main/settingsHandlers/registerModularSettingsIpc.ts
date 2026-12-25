import { app, type BrowserWindow } from "electron";
import { dataDir, resolveBundledRoot } from "../../core/paths.ts";
import type { StationAccount } from "../../core/stationAccount.ts";
import { forShow } from "../../core/trace.ts";
import type { CustomBrainDownloadProgressView } from "../../shared/customBrainIpc.ts";
import type {
  HardwareRecommendationView,
  ModelDownloadStatusView,
  SettingsView,
  SyncSettingsSummaryView,
} from "../../shared/settings.ts";
import type { WindowsAgentPlatformStatus } from "../../shared/windowsAgentPlatform.ts";
import { registerTailscaleMeshIpc } from "../tailscaleMeshIpc.ts";
import {
  registerAvatarStudioIpc,
  type StageContextYieldController,
} from "./avatarStudioIpc.ts";
import { registerCloudCascadeIpc } from "./cloudCascadeIpc.ts";
import { registerCompanionSoulIpc } from "./companionSoulIpc.ts";
import { registerComputeAudioIpc } from "./computeAudioIpc.ts";
import {
  registerConnectorsSyncIpc,
  type ConnectorsSyncIpcHandle,
} from "./connectorsSyncIpc.ts";
import { registerContinuityReachyIpc } from "./continuityReachyIpc.ts";
import { registerDreamingIpc } from "./dreamingIpc.ts";
import { registerEvolutionSettingsIpc } from "./evolutionSettingsIpc.ts";
import { registerHouseholdRoomsIpc } from "./householdRoomsIpc.ts";
import { registerLessonsIpc } from "./lessonsIpc.ts";
import { registerMemoryOsPrivacyIpc } from "./memoryOsPrivacyIpc.ts";
import { registerMissionRecoveryIpc } from "./missionRecoveryIpc.ts";
import { registerOnboardingShippingIpc } from "./onboardingShippingIpc.ts";
import {
  registerRealtimeReflexIpc,
  type RealtimeReflexIpcHandle,
} from "./realtimeReflexIpc.ts";
import { registerSecurityGrantsIpc } from "./securityGrantsIpc.ts";
import type { SettingsIpcDeps } from "./settingsIpcTypes.ts";
import { buildConnectorsStatusView } from "./settingsViewBuilder.ts";
import { registerSmartHomeDreamingIpc } from "./smartHomeDreamingIpc.ts";
import { registerSovereignRecoveryIpc } from "./sovereignRecoveryIpc.ts";
import { registerFlourishingIpc } from "./flourishingIpc.ts";
import { registerStoriesSettingsIpc } from "./storiesIpc.ts";
import { registerTruthfulnessIpc } from "./truthfulnessIpc.ts";
import { registerWhiteBoxProbeSettingsIpc } from "../whiteBoxProbeIpc.ts";
import { registerVocabularyIpc } from "./vocabularyIpc.ts";
import { registerVoiceHardwareIpc } from "./voiceHardwareIpc.ts";
import { registerVrmXrContinuityIpc } from "./vrmXrContinuityIpc.ts";

export interface ModularSettingsIpcHandles {
  connectorsSyncHandle: ConnectorsSyncIpcHandle;
  realtimeReflexHandle: RealtimeReflexIpcHandle;
}

/**
 * Wires all modular Settings IPC handler suites cleanly outside `settingsIpc.ts`
 * while preserving zero value back-imports into `settingsIpc.ts`.
 */
export function registerModularSettingsIpc(ctx: {
  deps: SettingsIpcDeps;
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent) => void;
  fromSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => boolean;
  assertDataUnlocked: (actionLabel: string) => void;
  isDataLocked: () => boolean;
  getSettingsWindow: () => BrowserWindow | null;
  settingsView: () => SettingsView;
  encryptionStatusNow: () => NonNullable<SettingsView["encryption"]>;
  syncStatusViewNow: () => SyncSettingsSummaryView;
  probeHardwareView: (force: boolean) => Promise<HardwareRecommendationView>;
  stationAccount: () => StationAccount | null;
  getStationAccountAtRest: () => StationAccount | null;
  rereadStationAccount: () => Promise<void>;
  clearResetAsked: () => void;
  sendDownloadProgress: (status: ModelDownloadStatusView) => void;
  sendCustomBrainDownloadProgress: (progress: CustomBrainDownloadProgressView) => void;
  sendWindowsAgentStatus: (status?: WindowsAgentPlatformStatus) => void;
  avatarStudioStageYield: StageContextYieldController;
}): ModularSettingsIpcHandles {
  const {
    deps,
    assertSettingsWindow,
    fromSettingsWindow,
    assertDataUnlocked,
    isDataLocked,
    getSettingsWindow,
    settingsView,
  } = ctx;
  const { config } = deps;

  registerVoiceHardwareIpc({
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    settingsView,
    reach: deps.reach,
    board: deps.board,
    getStationAccountAtRest: ctx.getStationAccountAtRest,
    rereadStationAccount: ctx.rereadStationAccount,
    clearResetAsked: ctx.clearResetAsked,
    micHotplugState: deps.micHotplugState,
    selectMicDevice: deps.selectMicDevice,
    callHushingState: deps.callHushingState,
    expressiveTtsStatus: deps.expressiveTtsStatus,
    smartTurnStatus: deps.smartTurnStatus,
    configureSmartTurn: deps.configureSmartTurn,
    duplexVoiceStatus: deps.duplexVoiceStatus,
    configureDuplexVoice: deps.configureDuplexVoice,
    probeDuplexSpeechEndpoint: deps.probeDuplexSpeechEndpoint,
    resolveDuplexTask: deps.resolveDuplexTask,
    dataDir: deps.dataDir,
  });

  registerTruthfulnessIpc({
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    isDataLocked,
    onnxSpanVerifierStatus: deps.onnxSpanVerifierStatus,
    dataDir: deps.dataDir,
  });

  registerWhiteBoxProbeSettingsIpc({
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    isDataLocked,
    whiteBoxProbes: deps.whiteBoxProbes,
    attachedClient: deps.attachedClient,
  });

  registerVocabularyIpc({
    config,
    assertSettingsWindow,
    isDataLocked,
    settingsView,
    attachedClient: deps.attachedClient,
    sayWord: deps.sayWord,
  });

  registerLessonsIpc({
    ...deps,
    assertSettingsWindow,
    assertDataUnlocked,
    getSettingsWindow,
  });

  registerCompanionSoulIpc({
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    getSettingsWindow,
    settingsView,
    memoryStore: deps.memoryStore,
    recall: deps.recall,
    loadCharacterBundle: deps.loadCharacterBundle,
    onCharacterChanged: deps.onCharacterChanged,
    onCharacterReset: deps.onCharacterReset,
    onMemoryChanged: deps.onMemoryChanged,
    episodicGraph: deps.episodicGraph,
    dailyRituals: deps.dailyRituals,
    stories: deps.stories,
    openLoops: deps.openLoops,
    lessons: deps.lessons,
    practice: deps.practice,
    isDataLocked,
    resourceGovernor: deps.resourceGovernor,
    attentionArbiter: deps.attentionArbiter,
    modelRouter: deps.modelRouter,
    traces: () => forShow(deps.traces.list()),
    latestTtfaMs: deps.latestTtfaMs,
    hearing: deps.hearing,
    latestAecErleDb: deps.latestAecErleDb,
    attachedClient: deps.attachedClient,
    encryptedStore: deps.encryptedStore,
    dataDir: deps.dataDir,
    workspaceDir: deps.workspaceDir,
  });

  const storyDeps = { stories: deps.stories, attachedClient: deps.attachedClient };
  registerStoriesSettingsIpc({ ...storyDeps, assertSettingsWindow, assertDataUnlocked });

  const twoPartDownload = registerOnboardingShippingIpc({
    deps,
    assertSettingsWindow,
    assertDataUnlocked,
    settingsView,
    probeHardware: ctx.probeHardwareView,
    stationUsername: () => ctx.stationAccount()?.username ?? null,
    sendToSettingsWindow: (channel, payload) => {
      const win = getSettingsWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send(channel, payload);
      }
    },
  });

  registerCloudCascadeIpc({
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    isDataLocked,
    settingsView,
    engine: deps.engine,
    chooseBrain: deps.chooseBrain,
    twoPartDownload,
    allowHelperModel: deps.allowHelperModel,
    fasterReplies: deps.fasterReplies,
    allowRecallModel: deps.allowRecallModel,
    visionSidecar: deps.visionSidecar,
    probeFetch: deps.probeFetch,
    checkConnectivity: deps.checkConnectivity,
    replayOfflineOutbox: deps.replayOfflineOutbox,
    resourceGovernor: deps.resourceGovernor,
    customBrainManager: deps.customBrainManager,
    customBrainCall: deps.customBrainCall,
    onCustomBrainChanged: deps.onCustomBrainChanged,
    cloudProfileCard: deps.cloudProfileCard,
    costAudit: deps.costAudit,
    isSessionReadLocalOnly: deps.isSessionReadLocalOnly,
    modelRouter: deps.modelRouter,
    managedLlamaServer: deps.managedLlamaServer,
    builtInEngineHold: deps.builtInEngineHold,
    onInferenceChanged: deps.onInferenceChanged,
    onCascadeChanged: deps.onCascadeChanged,
    attachedClient: deps.attachedClient,
    sendDownloadProgress: ctx.sendDownloadProgress,
    sendCustomBrainDownloadProgress: ctx.sendCustomBrainDownloadProgress,
    rebuildTrayMenu: deps.rebuildTrayMenu,
  });

  registerMissionRecoveryIpc({
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    getSettingsWindow,
    settingsView,
    board: deps.board,
    approveMissionRecovery: deps.approveMissionRecovery,
    rejectMissionRecovery: deps.rejectMissionRecovery,
    attachedClient: deps.attachedClient,
    onTacticalOfficerChanged: deps.onTacticalOfficerChanged,
    windowsAgentPlatform: deps.windowsAgentPlatform,
    windowsAgentPlatformStatus: deps.windowsAgentPlatformStatus,
    onWindowsAgentPlatformChanged: deps.onWindowsAgentPlatformChanged,
    sendWindowsAgentStatus: ctx.sendWindowsAgentStatus,
    contextPulse: deps.contextPulse,
    guidedCoach: deps.guidedCoach,
    isFullscreenGameActive: deps.isFullscreenGameActive,
    acousticClassifierStatus: deps.acousticClassifierStatus,
    setAcousticClassifierEnabled: deps.setAcousticClassifierEnabled,
  });

  registerSecurityGrantsIpc({
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    settingsView,
    encryptionStatusNow: ctx.encryptionStatusNow,
    encryptedStore: deps.encryptedStore,
    encryptionLockState: deps.encryptionLockState,
    retryUnlockEncryption: deps.retryUnlockEncryption,
    recoverEncryptionAccess: deps.recoverEncryptionAccess,
    quarantineLockedData: deps.quarantineLockedData,
    recoveryTargetKeyring: deps.recoveryTargetKeyring,
    relaunchAfterRestore: deps.relaunchAfterRestore,
    onListenersChanged: deps.onListenersChanged,
    communityKeyStore: deps.communityKeyStore,
    attachedClient: deps.attachedClient,
  });

  const connectorsSyncHandle = registerConnectorsSyncIpc({
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    isDataLocked,
    isHandsOff: () => config.value.handsOff === true,
    sealedDataDir: () => deps.dataDir?.() || dataDir(),
    settingsView,
    connectorsViewNow: () => buildConnectorsStatusView(deps),
    syncStatusViewNow: ctx.syncStatusViewNow,
    refreshSyncStatus: deps.refreshSyncStatus,
    memoryStore: deps.memoryStore,
    encryptedStore: deps.encryptedStore,
    connectorManager: deps.connectorManager,
    onConnectorsChanged: deps.onConnectorsChanged,
    onMemoryChanged: deps.onMemoryChanged,
    runDreamingNow: deps.runDreamingNow,
    listSkills: deps.listSkills,
    previewMigration: deps.previewMigration,
    applyMigration: deps.applyMigration,
    syncPairBegin: deps.syncPairBegin,
    syncPairCancel: deps.syncPairCancel,
    syncPairConfirmIncoming: deps.syncPairConfirmIncoming,
    syncPairRejectIncoming: deps.syncPairRejectIncoming,
    syncPairJoinStart: deps.syncPairJoinStart,
    syncPairJoinConfirm: deps.syncPairJoinConfirm,
    syncPairJoinCancel: deps.syncPairJoinCancel,
    syncRunNow: deps.syncRunNow,
    syncUnpairPeer: deps.syncUnpairPeer,
    revokeDeviceEverywhere: deps.revokeDeviceEverywhere,
  });

  registerDreamingIpc({
    assertSettingsWindow,
    assertDataUnlocked,
    settingsView,
    memoryDreamer: deps.memoryDreamer,
    memoryStore: deps.memoryStore,
    openLoops: deps.openLoops,
    recall: deps.recall,
    onMemoryChanged: deps.onMemoryChanged,
    attachedClient: deps.attachedClient,
  });

  registerTailscaleMeshIpc({
    station: () => deps.reach()?.station ?? null,
    fromTrustedWindow: (event) => fromSettingsWindow(event),
  });

  registerAvatarStudioIpc({
    assertSettingsWindow,
    assertDataUnlocked,
    dataDir: deps.dataDir,
    bundledRootDir: () => resolveBundledRoot(app.getAppPath()),
    stageContextYield: ctx.avatarStudioStageYield,
  });

  registerEvolutionSettingsIpc({
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    isDataLocked,
    sealedDataDir: () => deps.dataDir?.() || dataDir(),
    encryptedStore: deps.encryptedStore,
    memoryStore: deps.memoryStore,
    mcpHub: deps.mcpHub,
    getNeuralAnimationStatus: deps.getNeuralAnimationStatus,
    skillEvolutionController: deps.skillEvolutionController,
    attachedClient: deps.attachedClient,
  });

  registerMemoryOsPrivacyIpc({
    assertSettingsWindow,
    assertDataUnlocked,
    config,
    getSettingsWindow,
    getMemoryOs: () => deps.memoryOs?.() ?? null,
    getMemoryStore: () => deps.memoryStore?.() ?? null,
    getErasureReceiptStore: () => deps.erasureReceiptStore?.() ?? null,
    getEncryptedStore: () => deps.encryptedStore?.() ?? null,
    getDataDir: () => deps.dataDir?.() || dataDir(),
    ...(deps.previewDaemonErasureCascade
      ? { previewDaemonErasureCascade: deps.previewDaemonErasureCascade }
      : {}),
    ...(deps.executeDaemonErasureCascade
      ? { executeDaemonErasureCascade: deps.executeDaemonErasureCascade }
      : {}),
    ...(deps.listDaemonErasureReceipts
      ? { listDaemonErasureReceipts: deps.listDaemonErasureReceipts }
      : {}),
  });

  registerSmartHomeDreamingIpc({
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    getDataDir: () => deps.dataDir?.() || dataDir(),
    getEncryptedStore: () => deps.encryptedStore?.() ?? null,
    getMemoryOs: () => deps.memoryOs?.() ?? null,
    getMemoryStore: () => deps.memoryStore?.() ?? null,
    getErasureReceiptStore: () => deps.erasureReceiptStore?.() ?? null,
    ...(deps.executeDaemonErasureCascade
      ? { executeDaemonErasureCascade: deps.executeDaemonErasureCascade }
      : {}),
    attachedClient: deps.attachedClient,
  });

  registerComputeAudioIpc({
    deps,
    assertSettingsWindow,
    assertDataUnlocked,
    isDataLocked,
  });

  registerContinuityReachyIpc({
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    attentionArbiter: deps.attentionArbiter,
    reach: deps.reach,
    reachyMini: deps.reachyMini,
    attachedClient: deps.attachedClient,
  });

  registerVrmXrContinuityIpc({
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    isDataLocked,
    attentionArbiter: deps.attentionArbiter,
    reach: deps.reach,
    isFullscreenGameActive: deps.isFullscreenGameActive,
    gameWatch: deps.gameWatch,
    getNeuralAnimationStatus: deps.getNeuralAnimationStatus,
    getDataDir: () => deps.dataDir?.() || dataDir(),
    getEncryptedStore: () => deps.encryptedStore?.() ?? null,
    getErasureReceiptStore: () => deps.erasureReceiptStore?.() ?? null,
    roomTwin: deps.roomTwin,
    attachedClient: deps.attachedClient,
  });

  const realtimeReflexHandle = registerRealtimeReflexIpc({
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    isDataLocked,
    resourceGovernor: deps.resourceGovernor,
    gameWatch: deps.gameWatch,
    sendToMainWindow: (channel, payload) => {
      deps.sendToWindow(channel, payload);
    },
    attachedClient: deps.attachedClient,
  });

  registerHouseholdRoomsIpc({
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    getDataDir: () => deps.dataDir?.() || dataDir(),
    getEncryptedStore: () => deps.encryptedStore?.() ?? null,
    attachedClient: deps.attachedClient,
  });

  registerSovereignRecoveryIpc({
    config,
    assertSettingsWindow,
    assertDataUnlocked,
    isDataLocked,
    getSettingsWindow,
    getEncryptedStore: () => deps.encryptedStore?.() ?? null,
    getMemoryOs: () => deps.memoryOs?.() ?? null,
    getErasureReceiptStore: () => deps.erasureReceiptStore?.() ?? null,
    getReach: () => deps.reach?.() ?? null,
    getDataDir: () => deps.dataDir?.() || dataDir(),
    encryptionLockState: deps.encryptionLockState,
    recoverEncryptionAccess: deps.recoverEncryptionAccess,
    recoveryTargetKeyring: deps.recoveryTargetKeyring,
    relaunchAfterRestore: deps.relaunchAfterRestore,
    attachedClient: deps.attachedClient,
  });

  registerFlourishingIpc({
    assertSettingsWindow,
    assertDataUnlocked,
    isDataLocked,
    getEncryptedStore: () => deps.encryptedStore?.() ?? null,
    getDataDir: () => deps.dataDir?.() || dataDir(),
    attachedClient: deps.attachedClient,
  });

  return { connectorsSyncHandle, realtimeReflexHandle };
}
