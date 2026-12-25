import type { BaseWindow } from "electron";
import type { ConfigStore } from "../../core/config.ts";
import type { KeyUnavailableError } from "../../core/encryptedStore.ts";
import type { LanguageCode } from "../../core/languages.ts";
import type { AttachedDaemonClient } from "../../daemon/attachedClient.ts";
import type { AstraDaemon } from "../../daemon/runtime.ts";
import type { AppState } from "../../shared/ipc.ts";
import type { buildDesktopIpcExtraHandlers } from "../bootstrap/attachedAndDesktopEvents.ts";
import { createDesktopTrayController } from "../bootstrap/mainRuntimeWiring.ts";
import type { buildSettingsControllerDeps } from "../bootstrap/settingsControllerDeps.ts";
import { createDesktopUiActions } from "../bootstrap/stageWindowOps.ts";
import type { VoiceController } from "../voiceControl.ts";
import type { WorkPresenceController } from "../workPresence.ts";
import type {
  MainAuxState,
  MainDesktopUiContext,
  MainSettingsController,
  MainSettingsDepsArgsContext,
  MainWorkbenchController,
  StageSubsystems,
} from "./types.ts";

export function buildSettingsDepsArgs(
  ctx: MainSettingsDepsArgsContext,
): Parameters<typeof buildSettingsControllerDeps>[0] {
  return {
    appOrigin: ctx.appOrigin,
    config: ctx.config,
    hearing: ctx.hearing,
    voice: ctx.voice,
    storiesInApp: ctx.storiesInApp,
    linuxDesktopEnv: ctx.linuxDesktopEnv,
    getDaemon: ctx.getDaemon,
    getAttachedClient: ctx.getAttachedClient,
    isAttachedMode: ctx.isAttachedMode,
    getAttachedPresence: ctx.getAttachedPresence,
    getSettingsController: ctx.getSettingsController,
    getCachedPortalNotice: () => ctx.aux.cachedPortalNotice,
    getRecentErrors: ctx.getRecentErrors,
    getCrashpadSummaries: () =>
      ctx.aux.updaterCrashDiag?.listCrashpadSummaries() ?? Promise.resolve([]),
    getSafeModeRollbackNotice: () =>
      ctx.aux.updaterCrashDiag?.getSafeModeRollbackNotice() ?? null,
    getLockedEncryptionError: ctx.getLockedEncryptionError,
    setLockedEncryptionError: ctx.setLockedEncryptionError,
    getRecoveryKeyringCtx: () => ctx.aux.recoveryKeyringCtx,
    setRecoveryKeyringCtx: (val) => {
      ctx.aux.recoveryKeyringCtx = val;
    },
    getPassphraseForRelaunch: () => ctx.aux.passphraseForRelaunch,
    setPassphraseForRelaunch: (value) => {
      ctx.aux.passphraseForRelaunch = value;
    },
    setQuitting: ctx.setQuitting,
    isFullscreenGameActive: ctx.isFullscreenGameActive,
    isStageYieldLowPower: () => ctx.aux.stageYieldLowPower,
    setAvatarStudioStageYielded: (yielded) => {
      ctx.aux.avatarStudioStageYielded = yielded;
    },
    getLatestMicHotplugState: () => ctx.aux.latestMicHotplugState,
    chooseBrain: ctx.chooseBrain,
    chooseLean: ctx.chooseLean,
    chooseLanguage: ctx.chooseLanguage,
    setHandsOff: ctx.setHandsOff,
    forgetConversations: ctx.forgetConversations,
    showLearned: ctx.showLearned,
    showActions: ctx.showActions,
    showSelfCheck: ctx.showSelfCheck,
    runSelfCheck: ctx.runSelfCheck,
    applyHotkeys: ctx.applyHotkeys,
    pageLook: ctx.pageLook,
    applyStageOptions: ctx.applyStageOptions,
    readStageEmbodimentConfig: ctx.stageSubsystems.readStageEmbodimentConfig,
    getStageNeuralAnimationStatus: ctx.stageSubsystems.getStageNeuralAnimationStatus,
    showWindow: ctx.showWindow,
    importModel: ctx.importModel,
    getEffectiveWebcamStatus: ctx.stageSubsystems.getEffectiveWebcamStatus,
    getEffectivePerchStatus: ctx.getEffectivePerchStatus,
    getEffectiveSubtitlesStatus: ctx.stageSubsystems.getEffectiveSubtitlesStatus,
    syncLiveSubtitles: ctx.stageSubsystems.syncLiveSubtitles,
    loadAndBindCharacterBundle: ctx.loadAndBindCharacterBundle,
    loadModelBundle: ctx.loadModelBundle,
    interruptBrain: ctx.interruptBrain,
    gameOnCard: ctx.stageSubsystems.gameOnCard,
    sendCustomBrainTelemetry: ctx.stageSubsystems.sendCustomBrainTelemetry,
    collectDesktopRedactionExtras: ctx.stageSubsystems.collectDesktopRedactionExtras,
    readRepairListRpc: ctx.stageSubsystems.readRepairListRpc,
    syncDesktopCursorGazeTimer: ctx.stageSubsystems.syncDesktopCursorGazeTimer,
    appState: ctx.appState,
    sendPresence: ctx.sendPresence,
    sendToWindow: ctx.sendToWindow,
    rebuildTrayMenu: ctx.rebuildTrayMenu,
  };
}

export function createMainDesktopUiActions(ctx: MainDesktopUiContext) {
  return createDesktopUiActions({
    appOrigin: ctx.appOrigin,
    config: ctx.config,
    linuxDesktopEnv: ctx.linuxDesktopEnv,
    voice: ctx.voice,
    aux: ctx.aux,
    getDaemon: ctx.getDaemon,
    getAttachedClient: ctx.getAttachedClient,
    getMainWindow: ctx.getMainWindow,
    isFullscreenGameActive: ctx.isFullscreenGameActive,
    syncLiveSubtitles: ctx.stageSubsystems.syncLiveSubtitles,
    sendToWindow: ctx.sendToWindow,
    appState: ctx.appState,
    sendPresence: ctx.sendPresence,
    rebuildTrayMenu: ctx.rebuildTrayMenu,
    interruptBrain: ctx.interruptBrain,
    showWindow: ctx.showWindow,
    notifyOnly: ctx.notifyOnly,
    showNotice: ctx.showNotice,
    repairsChanged: () => ctx.getWorkbench().repairsChanged(),
    exportSupportBundle: () => ctx.getSettings().exportSupportBundle(),
  });
}

export interface MainTrayContext {
  config: ConfigStore;
  windowTitle: string;
  voice: VoiceController;
  settings: MainSettingsController;
  workbench: MainWorkbenchController;
  aux: MainAuxState;
  getMainWindow: () => BaseWindow | null;
  getDaemon: () => AstraDaemon | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  getClickThrough: () => boolean;
  showWindow: (focusInput: boolean) => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
  chooseBrain: (brain: ConfigStore["value"]["brain"]) => void;
  chooseLanguage: (language: LanguageCode) => void;
  setHandsOff: (off: boolean) => Promise<void>;
  showSelfCheck: () => Promise<void>;
  showActions: () => Promise<void>;
  showLearned: () => Promise<void>;
  forgetConversations: () => Promise<void>;
  toldStopped: () => void;
  importModel: () => Promise<void>;
  removeModel: () => Promise<void>;
  setClickThrough: (on: boolean) => void;
  setWindowPerching: (on: boolean) => Promise<void>;
  setLiveSubtitlesEnabled: (on: boolean) => Promise<void>;
  setLiveSubtitlesMode: (mode: ConfigStore["value"]["liveSubtitles"]["mode"]) => Promise<void>;
  setLiveSubtitlesDualLine: (dual: boolean) => Promise<void>;
  resetWindowToPrimary: () => void;
  forceReleaseVram: () => Promise<void>;
  restartInSafeMode: () => Promise<void>;
  exportSupportBundle: () => Promise<void>;
}

export function createMainTrayController(ctx: MainTrayContext) {
  return createDesktopTrayController({
    config: ctx.config,
    windowTitle: ctx.windowTitle,
    voice: ctx.voice,
    settings: ctx.settings,
    workbench: ctx.workbench,
    getMainWindow: ctx.getMainWindow,
    getDaemon: ctx.getDaemon,
    newConversation: async () => {
      await ctx.getAttachedClient()?.newConversation();
    },
    getLiveSubtitlesController: () => ctx.aux.liveSubtitlesController,
    getClickThrough: ctx.getClickThrough,
    showWindow: ctx.showWindow,
    sendToWindow: ctx.sendToWindow,
    chooseBrain: ctx.chooseBrain,
    chooseLanguage: ctx.chooseLanguage,
    setHandsOff: ctx.setHandsOff,
    showSelfCheck: ctx.showSelfCheck,
    showActions: ctx.showActions,
    showLearned: ctx.showLearned,
    forgetConversations: ctx.forgetConversations,
    toldStopped: ctx.toldStopped,
    importModel: ctx.importModel,
    removeModel: ctx.removeModel,
    setClickThrough: ctx.setClickThrough,
    setWindowPerching: ctx.setWindowPerching,
    setLiveSubtitlesEnabled: ctx.setLiveSubtitlesEnabled,
    setLiveSubtitlesMode: ctx.setLiveSubtitlesMode,
    setLiveSubtitlesDualLine: ctx.setLiveSubtitlesDualLine,
    resetWindowToPrimary: ctx.resetWindowToPrimary,
    forceReleaseVram: ctx.forceReleaseVram,
    restartInSafeMode: ctx.restartInSafeMode,
    exportSupportBundle: ctx.exportSupportBundle,
  });
}

export interface MainDesktopIpcExtraContext {
  config: ConfigStore;
  aux: MainAuxState;
  stageSubsystems: StageSubsystems;
  settings: MainSettingsController;
  getDaemon: () => AstraDaemon | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  isAttachedMode: () => boolean;
  getLockedEncryptionError: () => KeyUnavailableError | null;
  isFullscreenGameActive: () => boolean;
  getWorkPresence: () => WorkPresenceController | null;
  setLiveSubtitlesEnabled: (on: boolean) => Promise<void>;
  grantKillSwitchRevokeNow: (reason: string) => {
    revokedCount: number;
    activeCount: number;
    elapsedMs: number;
  };
  appState: (showNotice: boolean) => AppState;
  sendToWindow: (channel: string, payload?: unknown) => void;
  sendPresence: () => void;
}

export function buildMainDesktopIpcExtraArgs(
  ctx: MainDesktopIpcExtraContext,
): Parameters<typeof buildDesktopIpcExtraHandlers>[0] {
  return {
    config: ctx.config,
    getDaemon: ctx.getDaemon,
    getAttachedClient: ctx.getAttachedClient,
    isAttachedMode: ctx.isAttachedMode,
    getLockedEncryptionError: ctx.getLockedEncryptionError,
    isFullscreenGameActive: ctx.isFullscreenGameActive,
    isCameraPipelineEnabled: ctx.stageSubsystems.isCameraPipelineEnabled,
    currentWebcamPauseReason: ctx.stageSubsystems.currentWebcamPauseReason,
    syncMainWebcamStatus: ctx.stageSubsystems.syncMainWebcamStatus,
    setWebcamStatus: (status) => {
      ctx.aux.webcamStatus = status;
    },
    setLatestNeuralTelemetry: ctx.stageSubsystems.setLatestNeuralTelemetry,
    getStageNeuralAnimationStatus: ctx.stageSubsystems.getStageNeuralAnimationStatus,
    setLatestContextTainted: (tainted) => {
      ctx.aux.latestContextTainted = tainted;
    },
    setLatestMicHotplugState: (state) => {
      ctx.aux.latestMicHotplugState = state;
    },
    setLatestReachGeometry: (geometry) => {
      ctx.aux.latestReachGeometry = geometry;
    },
    setLatestUiOpenState: (state) => {
      ctx.aux.latestUiOpenState = state;
    },
    getWorkPresence: ctx.getWorkPresence,
    syncLiveSubtitles: ctx.stageSubsystems.syncLiveSubtitles,
    setLiveSubtitlesEnabled: ctx.setLiveSubtitlesEnabled,
    grantKillSwitchRevokeNow: ctx.grantKillSwitchRevokeNow,
    settings: ctx.settings,
    appState: ctx.appState,
    sendToWindow: ctx.sendToWindow,
    sendPresence: ctx.sendPresence,
  };
}
