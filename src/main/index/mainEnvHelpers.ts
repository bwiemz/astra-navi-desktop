import { join } from "node:path";
import { app, powerMonitor, type BaseWindow } from "electron";
import type { Agenda } from "../../core/agenda.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { IdeBridgeServer } from "../../core/ideBridge.ts";
import { resolveBundledRoot } from "../../core/paths.ts";
import type { SpeculativeIntentCoordinator } from "../../core/speculativeIntent.ts";
import type { ControlSeparationController } from "../../core/controlSeparation.ts";
import type {
  AttachedDaemonClient,
  AttachedPresenceSnapshot,
  DesktopDaemonHandle,
} from "../../daemon/attachedClient.ts";
import type { AstraDaemon } from "../../daemon/runtime.ts";
import type { PageLook } from "../../shared/appearance.ts";
import type { AppState } from "../../shared/ipc.ts";
import type { WorkTargetReply } from "../../shared/workPresence.ts";
import {
  buildVoiceAuxCallbacks,
  handleAttachedAuxEvent,
  wireEmbeddedDaemonRuntimeCallbacks,
} from "../bootstrap/attachedAndDesktopEvents.ts";
import { createPowerMonitorContinuityDispatchers } from "../bootstrap/desktopLifecycleHelpers.ts";
import {
  buildEmbeddedDaemonAuxUiBridge,
  buildVoiceExtraDeps,
  createStartupWindowCoordinator,
  disposeDesktopAuxShutdown,
  finalizeAttachedModeSession,
  registerAppLifecycleGuards,
} from "../bootstrap/mainRuntimeWiring.ts";
import {
  attachStageWindowAuxEvents,
  handleStageRenderProcessGone,
  type StageRendererRecoveryGuard,
} from "../bootstrap/stageWindowOps.ts";
import type { LinuxInputRegionController } from "../linuxInputRegion.ts";
import { createModelFiles } from "../modelFiles.ts";
import type { RegisteredAutoUpdaterHandle, UpdateInhibitorKind } from "../signedUpdater.ts";
import type { StageWindow } from "../stageWindow.ts";
import type { TheseTwoDesktop } from "../theseTwoDesktop.ts";
import type { VoiceController } from "../voiceControl.ts";
import type { WindowShowBehavior } from "../win32MpoGuard.ts";
import type { WindowPerchController } from "../windowPerching.ts";
import type { WorkPresenceController } from "../workPresence.ts";
import type {
  MainAuxState,
  MainModelFiles,
  MainSettingsController,
  StageSubsystems,
} from "./types.ts";

export function createMainModelFiles(input: {
  scheme: string;
  appOrigin: string;
  rendererDir: string;
  config: ConfigStore;
  getDaemon: () => AstraDaemon | null;
  getCommandLineImportStore: () => EncryptedStore | null;
  sendToWindow: (channel: string, payload?: unknown) => void;
  appState: (showNotice: boolean) => AppState;
  pageLook: () => PageLook;
}): MainModelFiles {
  const bundledRoot = resolveBundledRoot(app.getAppPath());
  return createModelFiles({
    encryptedStore: () => input.getDaemon()?.getEncryptedStore() ?? input.getCommandLineImportStore(),
    scheme: input.scheme,
    appOrigin: input.appOrigin,
    rendererDir: input.rendererDir,
    bundledRoot,
    sendToWindow: input.sendToWindow,
    appState: input.appState,
    pageLook: input.pageLook,
    onImportedStandaloneModel: async () => {
      if (input.config.value.characterBundle) {
        await input.config.update({ characterBundle: null }).catch((error: unknown) => {
          console.warn("[model] could not clear saved character bundle after import:", error);
        });
      }
    },
    defaultModelPath: join(bundledRoot, "assets", "models", "ai-navigator", "ai-navigator.pmx"),
  });
}

export function attachMainStageAuxEvents(
  created: StageWindow,
  env: {
    stageCrashRecovery: StageRendererRecoveryGuard;
    theseTwo: TheseTwoDesktop;
    isQuitting: () => boolean;
    isRecreatingWindow: () => boolean;
    isAttachedMode: () => boolean;
    getMainWindow: () => BaseWindow | null;
    getWindowPerchController: () => WindowPerchController | null;
    getWorkPresence: () => WorkPresenceController | null;
    clearStageAndInputRegion: () => void;
    setRecreatingWindow: (recreating: boolean) => void;
    createWindow: (opts?: { showOnReady?: WindowShowBehavior }) => BaseWindow;
    syncMainWebcamStatus: () => void;
    syncDesktopCursorGazeTimer: () => void;
    sendPresence: () => void;
    rebuildTrayMenu: () => void;
  },
): void {
  attachStageWindowAuxEvents(created, {
    isQuitting: env.isQuitting,
    isRecreatingWindow: env.isRecreatingWindow,
    isAttachedMode: env.isAttachedMode,
    getWindowPerchController: env.getWindowPerchController,
    getWorkPresence: env.getWorkPresence,
    onMainWindowClosed: (closedWindow) => {
      if (env.getMainWindow() === closedWindow) env.clearStageAndInputRegion();
    },
    syncMainWebcamStatus: env.syncMainWebcamStatus,
    syncDesktopCursorGazeTimer: env.syncDesktopCursorGazeTimer,
    sendPresence: env.sendPresence,
    resyncMarks: () => {
      void env.theseTwo.resync();
    },
    onRenderProcessGone: (details) => {
      handleStageRenderProcessGone(details, {
        recoveryGuard: env.stageCrashRecovery,
        getMainWindow: env.getMainWindow,
        setMainWindowNull: env.clearStageAndInputRegion,
        setRecreatingWindow: env.setRecreatingWindow,
        createWindow: env.createWindow,
        syncMainWebcamStatus: env.syncMainWebcamStatus,
        syncDesktopCursorGazeTimer: env.syncDesktopCursorGazeTimer,
        sendPresence: env.sendPresence,
        rebuildTrayMenu: env.rebuildTrayMenu,
      });
    },
  });
}

export function buildMainVoiceAuxCallbacks(env: {
  config: ConfigStore;
  getDaemon: () => AstraDaemon | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  isScreenLocked: () => boolean;
  getMainWindow: () => BaseWindow | null;
  getWindowPerchController: () => WindowPerchController | null;
  getVoice: () => VoiceController;
  syncUpdaterInhibitor: (
    kind: UpdateInhibitorKind,
    active: boolean,
    detail?: string,
  ) => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
}) {
  return buildVoiceAuxCallbacks(env);
}

export function buildMainVoiceExtraDeps(env: {
  config: ConfigStore;
  speculativeIntent: SpeculativeIntentCoordinator;
  theseTwo: TheseTwoDesktop;
  getControlSeparation: () => ControlSeparationController;
  aux: MainAuxState;
  getDaemon: () => AstraDaemon | null;
  getAgenda: () => Agenda | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  isScreenLocked: () => boolean;
  interruptBrain: () => void;
  rebuildTrayMenu: () => void;
  addTtsMs: (ms: number) => void;
}) {
  return buildVoiceExtraDeps(env);
}

export function buildMainEmbeddedAuxUiBridge(env: {
  workChanged: () => void;
  config: ConfigStore;
  voice: VoiceController;
  settings: MainSettingsController;
  theseTwo: TheseTwoDesktop;
  aux: MainAuxState;
  stageSubsystems: StageSubsystems;
  getMainWindow: () => BaseWindow | null;
  noteBrainDownload: Parameters<typeof buildEmbeddedDaemonAuxUiBridge>[0]["noteBrainDownload"];
  isScreenLocked: () => boolean;
  getTtsMsThisTurn: () => number;
  sendToWindow: (channel: string, payload?: unknown) => void;
  appState: (showNotice: boolean) => AppState;
  rebuildTrayMenu: () => void;
  showNotice: (text: string) => void;
  askAboutStep: (
    card: {
      mission: string;
      step: number;
      steps: number;
      title: string;
      where: string;
      command: string;
      reason: string;
    },
    sensitive: boolean,
    signal: AbortSignal,
  ) => Promise<boolean | null>;
  recordRecentError: (kind: string, reason: unknown) => void;
  interruptBrain: () => void;
  runSelfCheck: Parameters<typeof buildEmbeddedDaemonAuxUiBridge>[0]["runSelfCheck"];
  handleWorkTarget: (raw: unknown) => Promise<WorkTargetReply>;
}) {
  return buildEmbeddedDaemonAuxUiBridge({
    ...env,
    syncDesktopCursorGazeTimer: env.stageSubsystems.syncDesktopCursorGazeTimer,
    sendStageMissionUpdate: env.stageSubsystems.sendStageMissionUpdate,
    readStageEmbodimentConfig: env.stageSubsystems.readStageEmbodimentConfig,
  });
}

export function applyFullscreenGameState(env: {
  active: boolean;
  game?: string;
  config: ConfigStore;
  aux: MainAuxState;
  settings: MainSettingsController;
  voice: VoiceController;
  stageSubsystems: StageSubsystems;
  syncUpdaterInhibitor: (
    kind: UpdateInhibitorKind,
    active: boolean,
    detail?: string,
  ) => void;
  sendPresence: () => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
  applyStageOptions: (options?: { preserveFocus?: boolean }) => void;
  mpoTransition: { changed: boolean; preserveFocus: boolean };
}): void {
  env.syncUpdaterInhibitor("game-mode", env.active, env.game);
  env.settings.setGameModeYield(env.active);
  void env.aux.coachOverlayWindow?.setGameActive(env.active);
  env.stageSubsystems.syncMainWebcamStatus();
  env.stageSubsystems.syncDesktopCursorGazeTimer();
  env.sendPresence();
  if (env.mpoTransition.changed) {
    env.applyStageOptions({ preserveFocus: env.mpoTransition.preserveFocus });
  }
  if (env.active && env.game !== undefined) {
    if (env.config.value.yieldToGames) {
      env.sendToWindow("stage:yield-2d", { yield: true });
      void env.voice.yieldForGame(env.game).catch(() => undefined);
    }
  } else {
    if (!env.aux.avatarStudioStageYielded && !env.aux.stageYieldLowPower) {
      env.sendToWindow("stage:yield-2d", { yield: false });
    }
    void env.voice.resumeAfterGame().catch(() => undefined);
  }
}

export function handleMainAttachedAuxEvent(
  ev: { event: string; params: unknown },
  env: {
    config: ConfigStore;
    aux: MainAuxState;
    settings: MainSettingsController;
    voice: VoiceController;
    stageSubsystems: StageSubsystems;
    isScreenLocked: () => boolean;
    sendToWindow: (channel: string, payload?: unknown) => void;
    sendPresence: () => void;
    repairChanged: (change: unknown) => void;
    workChanged: () => void;
    noteBrainDownload: Parameters<typeof handleAttachedAuxEvent>[1]["noteBrainDownload"];
    refreshAttachedSnapshots: () => Promise<void>;
  },
): void {
  handleAttachedAuxEvent(ev, {
    config: env.config,
    isScreenLocked: env.isScreenLocked,
    getLatestContextTainted: () => env.aux.latestContextTainted,
    setLatestContextTainted: (tainted) => {
      env.aux.latestContextTainted = tainted;
    },
    sendToWindow: env.sendToWindow,
    sendPresence: env.sendPresence,
    settings: env.settings,
    readStageEmbodimentConfig: env.stageSubsystems.readStageEmbodimentConfig,
    getLiveSubtitlesController: () => env.aux.liveSubtitlesController,
    voice: env.voice,
    repairChanged: env.repairChanged,
    workChanged: env.workChanged,
    noteBrainDownload: env.noteBrainDownload,
    refreshAttachedSnapshots: env.refreshAttachedSnapshots,
  });
}

export async function finalizeMainAttachedSession(env: {
  attachedClient: AttachedDaemonClient;
  health: Extract<DesktopDaemonHandle<AstraDaemon>, { mode: "attached" }>["health"];
  config: ConfigStore;
  theseTwo: TheseTwoDesktop;
  getAttachedClient: () => AttachedDaemonClient | null;
  getAttachedPresence: () => AttachedPresenceSnapshot | null;
  refreshAttachedSnapshots: () => Promise<void>;
}) {
  return finalizeAttachedModeSession(env);
}

export function wireMainEmbeddedDaemon(env: {
  daemon: AstraDaemon;
  config: ConfigStore;
  aux: MainAuxState;
  settings: MainSettingsController;
  voice: VoiceController;
  stageSubsystems: StageSubsystems;
  isScreenLocked: () => boolean;
  isFullscreenGameActive: () => boolean;
  sendToWindow: (channel: string, payload?: unknown) => void;
  appState: (showNotice: boolean) => AppState;
}): (() => void) | null {
  return wireEmbeddedDaemonRuntimeCallbacks({
    daemon: env.daemon,
    config: env.config,
    settings: env.settings,
    voice: env.voice,
    isScreenLocked: env.isScreenLocked,
    isFullscreenGameActive: env.isFullscreenGameActive,
    isAvatarStudioStageYielded: () => env.aux.avatarStudioStageYielded,
    setStageYieldLowPower: (on) => {
      env.aux.stageYieldLowPower = on;
    },
    sendToWindow: env.sendToWindow,
    appState: env.appState,
    syncDesktopCursorGazeTimer: env.stageSubsystems.syncDesktopCursorGazeTimer,
    refreshPluginSandboxTelemetry: env.stageSubsystems.refreshPluginSandboxTelemetry,
  });
}

export function initMainStartupGuards(env: {
  getMainWindow: () => BaseWindow | null;
  isLockedEncryption: () => boolean;
  isQuitting: () => boolean;
  setQuitting: (next: boolean) => void;
  showWindow: (focusInput: boolean) => void;
  showLockedWindow: () => void;
}) {
  const startupWindowCoordinator = createStartupWindowCoordinator({
    hasLiveMainWindow: () => {
      const win = env.getMainWindow();
      return win !== null && !win.isDestroyed();
    },
    isLockedEncryption: env.isLockedEncryption,
    isQuitting: env.isQuitting,
    showWindow: env.showWindow,
  });
  registerAppLifecycleGuards({
    isLockedEncryption: env.isLockedEncryption,
    isQuitting: env.isQuitting,
    setQuitting: env.setQuitting,
    showWindow: env.showWindow,
    showLockedWindow: env.showLockedWindow,
    onSecondInstance: () => startupWindowCoordinator.onSecondInstance(),
  });
  return startupWindowCoordinator;
}

export function createMainPowerMonitorContinuity(env: {
  getDaemon: () => AstraDaemon | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  isAttachedMode: () => boolean;
  onPowerSleepOrLock: (reason: string, handOff?: boolean) => void;
  onPowerWakeOrUnlock: () => void;
}) {
  return createPowerMonitorContinuityDispatchers({
    ...env,
    isScreenStillLocked: () => {
      try {
        if (powerMonitor.getSystemIdleState(60) === "locked") return true;
      } catch {
        // Platform or test harness may not expose idle state.
      }
      return env.getDaemon()?.getOsEventBus()?.isPolledScreenLocked() === true;
    },
  });
}

export async function disposeMainAux(env: {
  desktopSelfRepairStopMs: number;
  aux: MainAuxState;
  releaseAllUpdaterInhibitors: () => void;
  takeAutoUpdaterHandle: () => RegisteredAutoUpdaterHandle | null;
  takeLinuxInputRegion: () => LinuxInputRegionController | null;
  takeWorkPresence: () => WorkPresenceController | null;
  takeWindowPerchController: () => WindowPerchController | null;
  takeRemoveKwinHelper: () => (() => Promise<void>) | null;
  watchIdeClients: (bridge: IdeBridgeServer | null) => void;
  beginVoiceShutdown: () => void;
}): Promise<void> {
  await disposeDesktopAuxShutdown(env);
}
