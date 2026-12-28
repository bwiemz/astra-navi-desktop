import { existsSync } from "node:fs";
import { join } from "node:path";
import { app, BaseWindow, globalShortcut, ipcMain, safeStorage, screen } from "electron";
import type { Agenda } from "../../core/agenda.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { ControlSeparationController } from "../../core/controlSeparation.ts";
import type { KeyUnavailableError } from "../../core/encryptedStore.ts";
import type { IdeBridgeServer } from "../../core/ideBridge.ts";
import { shouldPromptRecoveryKey } from "../../core/keyRecovery.ts";
import type { LanguageCode } from "../../core/languages.ts";
import type { PinnedMissionView } from "../../core/missionPlan.ts";
import { dataDir, herPrivateDirs, resolveBundledRoot, workspaceDir } from "../../core/paths.ts";
import { summarizeXdgPortalCapabilities } from "../../core/platform/xdgPortal.ts";
import {
  createRevisionPinnedPrefetchExecutors,
  type SpeculativeIntentCoordinator,
} from "../../core/speculativeIntent.ts";
import { userCacheDir } from "../../core/transientDirs.ts";
import type { VmcBridge, VmcBridgeIpcRegistration } from "../../core/vmcBridge.ts";
import type {
  AttachedDaemonClient,
  AttachedPresenceSnapshot,
} from "../../daemon/attachedClient.ts";
import type { AstraDaemon } from "../../daemon/runtime.ts";
import type { DaemonUiBridge } from "../../daemon/runtimeTypes.ts";
import type { BrainEvent, LiveSubtitlesMode } from "../../shared/ipc.ts";
import type { WorkTargetReply } from "../../shared/workPresence.ts";
import { registerBetaTelemetryIpc } from "../betaTelemetryIpc.ts";
import { BrowserDeck } from "../browser.ts";
import { scheduleDebugAids } from "../debugAids.ts";
import type { DetailJumps } from "../detailJumps.ts";
import { registerIdeBridgeIpc } from "../ideBridgeIpc.ts";
import { installKwinHelper, type LinuxDesktopEnvironment } from "../kwin.ts";
import type { LinuxInputRegionController } from "../linuxInputRegion.ts";
import type { LiveSubtitlesController } from "../liveSubtitles.ts";
import { registerMcpElicitationIpc } from "../mcpElicitationIpc.ts";
import type { ModelFiles } from "../modelFiles.ts";
import { createReports } from "../reports.ts";
import { resolveUnifiedDesktopKeyring } from "../safeStorageKeyring.ts";
import type { ModelDownloadStatusView } from "../../shared/brainDownload.ts";
import { brainDownloadDoor, pickBrain } from "../brainDownloadDoor.ts";
import type { DesktopSelfRepair } from "../selfRepairDesktop.ts";
import type { SettingsController } from "../settingsIpc.ts";
import type { RegisteredAutoUpdaterHandle } from "../signedUpdater.ts";
import type { StageWindow } from "../stageWindow.ts";
import { voiceLabel } from "../../shared/voiceNames.ts";
import { registerStoriesIpc, type StoriesAccess } from "../storiesIpc.ts";
import { registerMarksIpc, type TheseTwoDesktop } from "../theseTwoDesktop.ts";
import { createTrayMenu } from "../tray.ts";
import type { VoiceController } from "../voiceControl.ts";
import type { WindowPerchController } from "../windowPerching.ts";
import type { WorkPresenceController } from "../workPresence.ts";
import type { WorkbenchController } from "../workbenchIpc.ts";
import {
  resolveOrStartMainIdeBridge,
  seedDogfoodWorkbenchTraces,
} from "./attachedAndDesktopEvents.ts";
import { buildBetaTelemetryIpcDeps } from "./crashAndRollback.ts";
import {
  sanitizeMainPeripheralCue,
  sanitizeMainSharedAttentionGaze,
  type MainStageEmbodimentConfig,
} from "./stageRuntimeHelpers.ts";
import type { MainAuxState } from "./stageWindowOps.ts";
import { registerSupplementalSettingsIpc } from "./workbenchAndTrayDeps.ts";

export function buildEmbeddedDaemonAuxUiBridge(ctx: {
  config: ConfigStore;
  voice: VoiceController;
  settings: SettingsController;
  theseTwo: TheseTwoDesktop;
  aux: MainAuxState;
  getMainWindow: () => BaseWindow | null;
  noteBrainDownload: (now: ModelDownloadStatusView) => void;
  isScreenLocked: () => boolean;
  getTtsMsThisTurn: () => number;
  sendToWindow: (channel: string, payload?: unknown) => void;
  appState: (showNotice: boolean) => unknown;
  rebuildTrayMenu: () => void;
  showNotice: (text: string) => void;
  syncDesktopCursorGazeTimer: () => void;
  sendStageMissionUpdate: (pinned: PinnedMissionView | null) => void;
  workChanged: () => void;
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
  recordRecentError: (source: string, err: unknown) => void;
  interruptBrain: () => void;
  runSelfCheck: () => ReturnType<ReturnType<typeof createReports>["runSelfCheck"]>;
  handleWorkTarget: (raw: unknown) => Promise<WorkTargetReply>;
  readStageEmbodimentConfig: (overrides?: {
    oculesicsGaze?: boolean;
    neuralFaceGesture?: boolean;
    audio2FaceEndpointUrl?: string;
    gestureEndpointUrl?: string;
  }) => MainStageEmbodimentConfig;
}): Partial<DaemonUiBridge> & Record<string, unknown> {
  return {
    supportsPermissionPrompts: true,
    onRouteChanged: () => {
      queueMicrotask(() => {
        ctx.sendToWindow("app:state", ctx.appState(false));
        ctx.rebuildTrayMenu();
      });
    },
    onDownloadUpdate: ctx.noteBrainDownload,
    onShowNotice: ctx.showNotice,
    onStageReaction: (event, detail) => ctx.sendToWindow("stage:reaction", { event, detail }),
    onFocusCompanyMode: (active) => {
      ctx.sendToWindow("stage:focus-company", active);
    },
    onStageYield2D: (req) => {
      ctx.sendToWindow("stage:yield-2d", req);
      ctx.syncDesktopCursorGazeTimer();
    },
    onStageSuspend: (suspended) => {
      ctx.sendToWindow("stage:suspend", suspended);
      ctx.syncDesktopCursorGazeTimer();
    },
    onMissionChanged: (pinned) => {
      ctx.sendStageMissionUpdate(pinned);
    },
    onWorkChanged: ctx.workChanged,
    onAskUserStep: (card, sensitive, signal) => ctx.askAboutStep(card, sensitive, signal),
    onError: (source, err) => ctx.recordRecentError(source, err),
    onVoiceSpeak: (text, from) => ctx.voice.sendVoice({ type: "heard", text, from }),
    onVoiceStopSpeaking: (options) => ctx.voice.stopSpeaking(options),
    onVoiceMuteChanged: (state) => {
      ctx.voice.setMuted(state);
      ctx.aux.liveSubtitlesController?.setMicMuted(state.mic);
    },
    onAwayStop: () => ctx.interruptBrain(),
    onBrowserSearch: (words, stop) => {
      const deck = ctx.aux.browserDeck;
      return deck ? deck.search(words, stop) : Promise.resolve([]);
    },
    onBrowserRead: (url, signal) => {
      const deck = ctx.aux.browserDeck;
      if (!deck) throw new Error("Browser deck unavailable.");
      return deck.read(url, signal);
    },
    onMarksClipboard: (want) => ctx.theseTwo.answerClipboard(want),
    onNeedsHuman: (message) => {
      const mainWindow = ctx.getMainWindow();
      if (mainWindow && !mainWindow.isVisible()) mainWindow.showInactive();
      ctx.sendToWindow("brain:event", { type: "caution", message } satisfies BrainEvent);
    },
    onRunSelfCheck: () => ctx.runSelfCheck(),
    getTtsMsThisTurn: ctx.getTtsMsThisTurn,
    stationUsername: () => ctx.settings.stationUsername(),
    noteResetAsked: (device) => ctx.settings.noteResetAsked(device),
    setHandsAbilities: (abilities) => ctx.settings.setHandsAbilities(abilities),
    setPhoneLink: (has) => ctx.settings.setPhoneLink(has),
    setCanAskPassword: (can) => ctx.settings.setCanAskPassword(can),
    rereadStationAccount: () => ctx.settings.rereadStationAccount(),
    detectFirewall: () => ctx.settings.detectFirewall(),
    onTacticalStatusChange: (status) => {
      ctx.settings.sendTacticalStatus(status);
      ctx.sendToWindow("stage:tactical-telemetry", status);
    },
    onWorkTarget: (target) => ctx.handleWorkTarget(target),
    onWindowsAgentStatusChange: (status) => {
      ctx.settings.sendWindowsAgentStatus(status);
      ctx.sendToWindow("stage:windows-agent-telemetry", status);
    },
    onPeripheralCue: (cue: unknown) => {
      if (ctx.config.value.handsOff || ctx.isScreenLocked()) return;
      const clean = sanitizeMainPeripheralCue(cue);
      if (clean) ctx.sendToWindow("stage:peripheral-cue", clean);
    },
    onSharedAttentionGaze: (signal: unknown) => {
      if (ctx.config.value.handsOff || ctx.isScreenLocked()) {
        ctx.sendToWindow("stage:shared-attention-gaze", null);
        return;
      }
      const clean = sanitizeMainSharedAttentionGaze(signal);
      ctx.sendToWindow("stage:shared-attention-gaze", clean);
    },
    onStageEmbodimentChanged: (cfg: unknown) => {
      if (!cfg || typeof cfg !== "object") return;
      const rec = cfg as Record<string, unknown>;
      ctx.sendToWindow(
        "stage:embodiment-config",
        ctx.readStageEmbodimentConfig({
          oculesicsGaze: rec["oculesicsGaze"] !== false,
          neuralFaceGesture: rec["neuralFaceGesture"] === true,
          ...(typeof rec["audio2FaceEndpointUrl"] === "string"
            ? { audio2FaceEndpointUrl: rec["audio2FaceEndpointUrl"] }
            : {}),
          ...(typeof rec["gestureEndpointUrl"] === "string"
            ? { gestureEndpointUrl: rec["gestureEndpointUrl"] }
            : {}),
        }),
      );
    },
  };
}

export function buildDaemonReverseHandlers(ctx: {
  getBrowserDeck: () => BrowserDeck | null;
  theseTwo: TheseTwoDesktop;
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
  handleWorkTarget: (raw: unknown) => Promise<WorkTargetReply>;
}): Record<string, (params: Record<string, unknown>, rpcCtx: { signal: AbortSignal }) => unknown> {
  return {
    "ui.askPermission": async (params, rpcCtx) => {
      const card = params["card"] as
        | {
            mission: string;
            step: number;
            steps: number;
            title: string;
            where: string;
            command: string;
            reason: string;
          }
        | undefined;
      if (!card || typeof card !== "object") return null;
      const sensitive = params["sensitive"] === true;
      return ctx.askAboutStep(card, sensitive, rpcCtx.signal);
    },
    "ui.browserRead": async (params, rpcCtx) => {
      const url = typeof params["url"] === "string" ? params["url"] : "";
      const browserDeck = ctx.getBrowserDeck();
      if (!browserDeck || !url) throw new Error("Browser deck unavailable.");
      return browserDeck.read(url, rpcCtx.signal);
    },
    "ui.browserSearch": async (params, rpcCtx) => {
      const words = typeof params["words"] === "string" ? params["words"] : "";
      const browserDeck = ctx.getBrowserDeck();
      if (!browserDeck || !words) return [];
      return browserDeck.search(words, rpcCtx.signal);
    },
    "ui.workTarget": (params) => ctx.handleWorkTarget(params),
    // His clipboard, only while his own press of the mark key is in flight (win32/darwin).
    "ui.marksClipboard": (params) => ctx.theseTwo.answerClipboard(params["want"]),
  };
}

export async function finalizeAttachedModeSession(ctx: {
  attachedClient: AttachedDaemonClient;
  health: { pid: number; safeMode: boolean };
  config: ConfigStore;
  theseTwo: TheseTwoDesktop;
  getAttachedClient: () => AttachedDaemonClient | null;
  getAttachedPresence: () => AttachedPresenceSnapshot | null;
  refreshAttachedSnapshots: () => Promise<void>;
}): Promise<{
  stopFollowingMarks: () => void;
  promptRecoveryKey: boolean;
  safeModeBoot: { safeMode: boolean; consecutiveCrashes: number; reason: string | null };
}> {
  const { attachedClient } = ctx;
  console.info(
    `[desktop] Attached to existing headless AstraDaemon (pid=${ctx.health.pid}) at ${attachedClient.getSocketPath()}.`,
  );
  void attachedClient.openAudioPlane().catch((err: unknown) => {
    console.warn(
      "[desktop] Binary audio plane unavailable; using control-plane audio fallback:",
      err instanceof Error ? err.message : err,
    );
  });
  ctx.config.setRemoteBacking({
    update: async (patch) => {
      const live = ctx.getAttachedClient();
      if (!live) throw new Error("Attached AstraDaemon is disconnected.");
      await live.configPatch(patch);
    },
  });
  // His marks: sent again on every new connection, and cleared when the link drops.
  const stopFollowingMarks = ctx.theseTwo.followLink(attachedClient);
  void ctx.theseTwo.resync();
  await ctx.refreshAttachedSnapshots();
  const rk = await attachedClient
    .recoveryKeyStatus()
    .catch(() => ({ pending: false, hasSavedUserData: false, shouldPrompt: false }));
  const recoveryKeyPending = rk.pending === true;
  const promptRecoveryKey =
    typeof rk.shouldPrompt === "boolean"
      ? rk.shouldPrompt
      : shouldPromptRecoveryKey(rk.hasSavedUserData === true, { recoveryKeyPending });
  const attachedPresence = ctx.getAttachedPresence();
  const safeModeBoot = {
    safeMode: attachedPresence?.safeMode ?? ctx.health.safeMode,
    consecutiveCrashes: attachedPresence?.consecutiveCrashes ?? 0,
    reason: attachedPresence?.safeModeReason ?? null,
  };
  return { stopFollowingMarks, promptRecoveryKey, safeModeBoot };
}

export function createDesktopReportsController(ctx: {
  config: ConfigStore;
  voice: VoiceController;
  getDaemon: () => AstraDaemon | null;
  getBrainAsleepFor: () => string | null;
  describeBraveUse: () => ReturnType<SettingsController["describeBraveUse"]>;
}) {
  return createReports({
    config: ctx.config,
    engine: () => ctx.getDaemon()?.getEngine() ?? null,
    memoryStore: () => ctx.getDaemon()?.getMemoryStore() ?? null,
    archive: () => ctx.getDaemon()?.getArchive() ?? null,
    actions: () => ctx.getDaemon()?.getActionLog() ?? null,
    learner: () => ctx.getDaemon()?.getLearner() ?? null,
    noticeWatch: () => ctx.getDaemon()?.getNoticeWatch() ?? null,
    agenda: () => ctx.getDaemon()?.getAgenda() ?? null,
    gameWatch: () => ctx.getDaemon()?.getGameWatch() ?? null,
    initiative: () => ctx.getDaemon()?.getInitiative() ?? null,
    reach: () => ctx.getDaemon()?.getReach() ?? null,
    voiceName: () => (ctx.voice.voiceBackend() ? voiceLabel(ctx.voice.speakingVoice()) : null),
    speaker: () => ctx.voice.speaker(),
    listening: () => ctx.voice.listening(),
    brainAsleepFor: ctx.getBrainAsleepFor,
    describeBraveUse: ctx.describeBraveUse,
    hasNativeWinHands: () => {
      const adapter = ctx.getDaemon()?.getPlatformAdapter();
      if (adapter?.platform !== "win32") return false;
      return existsSync(join(resolveBundledRoot(app.getAppPath()), "hands", "win-hands-native"));
    },
  });
}

export function createDesktopTrayController(ctx: {
  config: ConfigStore;
  windowTitle: string;
  voice: VoiceController;
  settings: SettingsController;
  workbench: WorkbenchController;
  getMainWindow: () => BaseWindow | null;
  getDaemon: () => AstraDaemon | null;
  newConversation?: () => Promise<unknown>;
  getLiveSubtitlesController: () => LiveSubtitlesController | null;
  getClickThrough: () => boolean;
  showWindow: (focusInput: boolean) => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
  chooseBrain: (choice: string) => void;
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
  setLiveSubtitlesMode: (mode: LiveSubtitlesMode) => Promise<void>;
  setLiveSubtitlesDualLine: (on: boolean) => Promise<void>;
  resetWindowToPrimary: () => void;
  forceReleaseVram: () => Promise<void>;
  restartInSafeMode: () => Promise<void>;
  exportSupportBundle: () => Promise<void>;
}) {
  const menu = createTrayMenu({
    config: ctx.config,
    windowTitle: ctx.windowTitle,
    mainWindow: ctx.getMainWindow,
    brain: () => ctx.getDaemon()?.getBrain() ?? null,
    newConversation: ctx.newConversation,
    reach: () => ctx.getDaemon()?.getReach() ?? null,
    initiative: () => ctx.getDaemon()?.getInitiative() ?? null,
    speakingVoice: () => ctx.voice.speakingVoice(),
    designedVoices: () => ctx.voice.designedVoices(),
    fullVoiceReady: () => ctx.voice.fullVoiceReady(),
    startAtLogin: () => ctx.settings.startAtLogin(),
    noteStartAtLogin: (on) => ctx.settings.noteStartAtLogin(on),
    nameRequired: () => ctx.voice.nameRequired(),
    showWindow: ctx.showWindow,
    openSettings: () => ctx.settings.openSettings(),
    openWorkbench: (tab) => ctx.workbench.open(tab),
    sendToWindow: ctx.sendToWindow,
    chooseBrain: (choice) =>
      void pickBrain(choice, {
        engine: () => ctx.getDaemon()?.getEngine() ?? null,
        chooseBrain: ctx.chooseBrain,
        rebuildTrayMenu: () => menu.rebuildTrayMenu(),
      }).catch((error: unknown) => console.error("[tray] The brain was not changed:", error)),
    chooseLanguage: ctx.chooseLanguage,
    chooseVoice: (voiceEngine, design) => ctx.voice.chooseVoice(voiceEngine, design),
    setWatching: (on) => ctx.settings.setWatching(on),
    setHearingPc: (on) => ctx.settings.setHearingPc(on),
    setStationOpen: (on) => ctx.settings.setStationOpen(on),
    setHandsOff: ctx.setHandsOff,
    showSelfCheck: ctx.showSelfCheck,
    showActions: ctx.showActions,
    showLearned: ctx.showLearned,
    forgetConversations: ctx.forgetConversations,
    toldStopped: ctx.toldStopped,
    importModel: ctx.importModel,
    removeModel: ctx.removeModel,
    clickThrough: ctx.getClickThrough,
    setClickThrough: ctx.setClickThrough,
    setWindowPerching: ctx.setWindowPerching,
    setLiveSubtitlesEnabled: ctx.setLiveSubtitlesEnabled,
    setLiveSubtitlesMode: ctx.setLiveSubtitlesMode,
    setLiveSubtitlesDualLine: ctx.setLiveSubtitlesDualLine,
    liveSubtitlesMicMuted: () => ctx.getLiveSubtitlesController()?.getStatus().micMuted ?? false,
    setLiveSubtitlesMicMuted: (muted) => ctx.getLiveSubtitlesController()?.setMicMuted(muted),
    resetWindowToPrimary: ctx.resetWindowToPrimary,
    forceReleaseVram: ctx.forceReleaseVram,
    restartInSafeMode: ctx.restartInSafeMode,
    exportSupportBundle: ctx.exportSupportBundle,
  });
  return menu;
}

export async function registerSupplementalIpcAndKwin(ctx: {
  config: ConfigStore;
  settings: SettingsController;
  theseTwo: TheseTwoDesktop;
  detailJumps: DetailJumps;
  storiesInApp: StoriesAccess;
  linuxDesktopEnv: LinuxDesktopEnvironment | null;
  windowTitle: string;
  cornerMargin: { right: number; bottom: number };
  crashDumpsDir: string;
  aux: MainAuxState;
  getDaemon: () => AstraDaemon | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  getAttachedPresence: () => AttachedPresenceSnapshot | null;
  getLockedEncryptionError: () => KeyUnavailableError | null;
  fromStageSender: (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => boolean;
  fromMainWindow: (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => boolean;
  sendToWindow: (channel: string, payload?: unknown) => void;
  showWindow: (focusInput: boolean) => void;
  watchIdeClients: (bridge: IdeBridgeServer | null) => void;
}): Promise<{
  vmcBridge: VmcBridge;
  vmcBridgeIpc: VmcBridgeIpcRegistration;
  removeKwinHelper: (() => Promise<void>) | null;
  kwinCanResize?: boolean;
}> {
  const { vmcBridge, vmcBridgeIpc } = registerSupplementalSettingsIpc({
    config: ctx.config,
    settings: ctx.settings,
    getDaemon: ctx.getDaemon,
    getAttachedPresence: ctx.getAttachedPresence,
    getLockedEncryptionError: ctx.getLockedEncryptionError,
  });
  const { ideBridge, ownedByMain: ideBridgeOwnedByMain } = await resolveOrStartMainIdeBridge(
    ctx.getDaemon(),
    ctx.config,
  );
  ctx.aux.ideBridge = ideBridge;
  ctx.aux.ideBridgeOwnedByMain = ideBridgeOwnedByMain;
  ctx.watchIdeClients(ideBridge);
  registerIdeBridgeIpc({
    bridge: () => ideBridge,
    workspaceDir: () => workspaceDir(),
    fromTrustedWindow: (event) =>
      ctx.settings.fromSettingsWindow(event) || ctx.fromStageSender(event),
    fromMainWindow: ctx.fromStageSender,
    jumps: ctx.detailJumps,
  });
  registerMarksIpc(ipcMain, {
    fromMainWindow: ctx.fromStageSender,
    marks: ctx.theseTwo,
  });
  registerStoriesIpc({
    fromMainWindow: ctx.fromStageSender,
    assertDataUnlocked: (actionLabel) => {
      const lockedErr = ctx.getLockedEncryptionError();
      if (lockedErr) {
        throw new Error(
          lockedErr.message ||
            `Her encrypted data is locked; unlock it before ${actionLabel}.`,
        );
      }
    },
    stories: ctx.storiesInApp,
    attachedClient: ctx.getAttachedClient,
  });
  registerBetaTelemetryIpc(
    buildBetaTelemetryIpcDeps({
      fromTrustedWindow: (event) =>
        ctx.settings.fromSettingsWindow(event) || ctx.fromStageSender(event),
      getLockedEncryptionError: ctx.getLockedEncryptionError,
      getDiagHandle: () => ctx.aux.updaterCrashDiag,
      getInterruptionTelemetry: () => ctx.getDaemon()?.getInterruptionTelemetry() ?? null,
      fallbackCrashDumpsDir: ctx.crashDumpsDir,
      appVersion: () => app.getVersion(),
    }),
  );
  ctx.aux.mcpElicitationBroker = registerMcpElicitationIpc({
    assertMainWindow: (event) => {
      if (!ctx.fromMainWindow(event)) throw new Error("Not allowed from here.");
    },
    sendToMainWindow: ctx.sendToWindow,
    ensureMainWindowVisible: () => ctx.showWindow(false),
    getElicitationControllers: () => [
      ctx.getDaemon()?.getRoomProtocols().getElicitationController(),
      ctx.getDaemon()?.getMcpHub()?.elicitationController,
    ],
  });

  let removeKwinHelper: (() => Promise<void>) | null = null;
  let kwinCanResize: boolean | undefined;
  if (ctx.linuxDesktopEnv?.isKdeWayland) {
    removeKwinHelper = await installKwinHelper({
      appId: app.getName(),
      title: ctx.windowTitle,
      // A script the window manager reads: in the user's cache folder, not the data folder.
      scriptPath: join(userCacheDir(), "kwin-helper.js"),
      margin: ctx.cornerMargin,
      ownPid: process.pid,
    });
    kwinCanResize = removeKwinHelper !== null;
  } else if (ctx.linuxDesktopEnv?.notice) {
    console.info(`[desktop] ${ctx.linuxDesktopEnv.notice}`);
  }

  return {
    vmcBridge,
    vmcBridgeIpc,
    removeKwinHelper,
    ...(kwinCanResize !== undefined ? { kwinCanResize } : {}),
  };
}

export async function finalizeWindowStartupAndDebugAids(ctx: {
  config: ConfigStore;
  daemon: AstraDaemon | null;
  settings: SettingsController;
  workbench: WorkbenchController;
  voice: VoiceController;
  aux: MainAuxState;
  smokeFirstWindow: boolean;
  safeMode: boolean;
  promptRecoveryKey: boolean;
  brainDownloading: boolean;
  getMainWindow: () => BaseWindow | null;
  stageContents: () => Electron.WebContents | null;
  getStage: () => StageWindow | null;
  getWindowPerchController: () => WindowPerchController | null;
  rescueOffscreenWindow: () => void;
  applyHotkeys: () => { failed: string[] };
  createTray: () => void;
  syncLiveSubtitles: () => void;
  rebuildTrayMenu: () => void;
  sendPresence: () => void;
  sendCompanionStateEnums: () => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
}): Promise<void> {
  screen.on("display-added", () => {
    ctx.getWindowPerchController()?.stepNow();
    ctx.aux.liveSubtitlesController?.repositionOverlay();
  });
  screen.on("display-removed", () => {
    ctx.rescueOffscreenWindow();
    ctx.getWindowPerchController()?.stepNow();
    ctx.aux.liveSubtitlesController?.repositionOverlay();
  });
  screen.on("display-metrics-changed", () => {
    ctx.rescueOffscreenWindow();
    ctx.getWindowPerchController()?.stepNow();
    ctx.aux.liveSubtitlesController?.repositionOverlay();
  });
  const hotkeyStatus = ctx.applyHotkeys();
  if (hotkeyStatus.failed.length > 0) {
    console.warn(`[hotkeys] Failed to register: ${hotkeyStatus.failed.join(", ")}`);
  }
  ctx.createTray();

  const dogfoodWorkbench = process.env["ASTRA_NAVI_DOGFOOD_WORKBENCH"] === "1";
  if (dogfoodWorkbench && ctx.daemon) {
    await seedDogfoodWorkbenchTraces(ctx.daemon, () => ctx.workbench.open("missions"));
  }

  if (
    !dogfoodWorkbench &&
    !ctx.smokeFirstWindow &&
    (ctx.safeMode || ctx.promptRecoveryKey || (!ctx.config.value.onboardingComplete && !ctx.brainDownloading)) &&
    !process.env["AI_CHAN_DEBUG_CAPTURE"] &&
    !process.env["AI_CHAN_DEBUG_SETTINGS"]
  ) {
    ctx.settings.openSettings();
  }

  ctx.syncLiveSubtitles();
  ctx.rebuildTrayMenu();
  ctx.sendPresence();
  ctx.sendCompanionStateEnums();

  scheduleDebugAids({
    config: ctx.config,
    mainWindow: ctx.getMainWindow,
    mainContents: ctx.stageContents,
    stageCrop: () => ctx.getStage()?.cropState() ?? null,
    settingsWindow: () => ctx.settings.settingsWindow(),
    brain: () => ctx.daemon?.getBrain() ?? null,
    browserDeck: () => ctx.aux.browserDeck,
    listening: () => ctx.voice.listening(),
    audioBlocks: () => ctx.voice.audioBlocks(),
    sendToWindow: ctx.sendToWindow,
    openSettings: () => ctx.settings.openSettings(),
  });
}

export async function disposeDesktopAuxShutdown(ctx: {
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
  const { aux } = ctx;
  if (aux.quietOneHourTimer) { clearTimeout(aux.quietOneHourTimer); aux.quietOneHourTimer = null; }
  if (aux.autoUpdaterBootHealthyTimer) { clearTimeout(aux.autoUpdaterBootHealthyTimer); aux.autoUpdaterBootHealthyTimer = null; }
  if (aux.desktopCursorGazeTimer) { clearInterval(aux.desktopCursorGazeTimer); aux.desktopCursorGazeTimer = null; }
  ctx.releaseAllUpdaterInhibitors();
  ctx.takeAutoUpdaterHandle()?.dispose();
  aux.mcpElicitationBroker?.cancelAllPending();
  aux.mcpElicitationBroker = null;
  const diag = aux.updaterCrashDiag;
  aux.updaterCrashDiag = null;
  if (diag?.crashHealthStore) {
    await diag.crashHealthStore.markSessionCleanExit().catch(() => undefined);
  }
  ctx.takeLinuxInputRegion()?.dispose();
  aux.activeWindowDirectionTracker?.dispose();
  aux.activeWindowDirectionTracker = null;
  ctx.takeWorkPresence()?.dispose();
  await ctx.takeWindowPerchController()?.dispose().catch(() => undefined);
  const sub = aux.liveSubtitlesController;
  aux.liveSubtitlesController = null;
  await sub?.dispose().catch(() => undefined);
  const coach = aux.coachOverlayWindow;
  aux.coachOverlayWindow = null;
  await coach?.dispose().catch(() => undefined);

  // Before the voice winds down and the daemon stops: it ends any repair and writes host-stop.
  const host = aux.desktopSelfRepair;
  aux.desktopSelfRepair = null;
  if (host !== null) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      host.stop().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ctx.desktopSelfRepairStopMs);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
  }

  ctx.beginVoiceShutdown();
  globalShortcut.unregisterAll();
  aux.browserDeck?.dispose();
  aux.browserDeck = null;
  ctx.watchIdeClients(null);
  const ideBridge = aux.ideBridge;
  const ownedByMain = aux.ideBridgeOwnedByMain;
  aux.ideBridge = null;
  aux.ideBridgeOwnedByMain = false;
  if (ownedByMain) {
    await ideBridge?.stop().catch(() => undefined);
  }
  const removeKwin = ctx.takeRemoveKwinHelper();
  if (removeKwin) {
    await removeKwin().catch(() => undefined);
  }
}

export function buildVoiceExtraDeps(ctx: {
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
  return {
    spatialBinder: () => ctx.getDaemon()?.getSpatialBinder() ?? null,
    speculativePrefetchExecutors: createRevisionPinnedPrefetchExecutors(ctx.speculativeIntent, {
      active_window_context: async () =>
        ctx.getDaemon()?.getSharedAttention()?.getState().current ?? null,
      calendar_read: async () => {
        const agenda = ctx.getAgenda();
        if (!agenda) return [];
        const now = new Date();
        const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - 1;
        return agenda.between(now, new Date(end)).catch(() => []);
      },
      memory_recall: async ({ query }) =>
        ctx.getDaemon()?.getEpisodicGraph()?.queryEpisodes({ query, limit: 4 }) ?? [],
    }),
    getActiveBrainModelId: () =>
      ctx.config.value.inference.managedLlamaServer?.modelId || ctx.config.value.brain,
    onSpeechForHer: () => tellMessageComing(ctx.getDaemon(), ctx.getAttachedClient()),
    fastFollowUps: () => ctx.getDaemon()?.getFastFollowUps() ?? null,
    clearAttachedFollowUps: () => {
      void ctx.getAttachedClient()?.clearFollowUps().catch(() => undefined);
    },
    missionInbox: () => ctx.getDaemon()?.getMissionInbox() ?? null,
    gameWatch: () => ctx.getDaemon()?.getGameWatch() ?? null,
    buildWatch: () => ctx.getDaemon()?.getBuildWatch() ?? null,
    standingOrders: () => ctx.getDaemon()?.getStandingOrders() ?? null,
    marks: () => ctx.theseTwo.voice,
    expressiveGpuTtsConfig: () => ctx.config.value.voice.expressiveGpuTts,
    resourceGovernor: () => ctx.getDaemon()?.getResourceGovernor() ?? null,
    getFreeVramBytes: () => ctx.getDaemon()?.getEngine()?.freeVramBytes() ?? Promise.resolve(null),
    isOffline: () => ctx.getDaemon()?.getOfflineCoordinator()?.getState().online === false,
    companionState: () => ctx.getDaemon()?.getCompanionState()?.snapshot() ?? null,
    isScreenLocked: ctx.isScreenLocked,
    interruptBrain: ctx.interruptBrain,
    controlSeparation: ctx.getControlSeparation,
    rebuildTrayMenu: () => ctx.rebuildTrayMenu(),
    onTtsMs: (ms: number) => {
      ctx.addTtsMs(ms);
    },
    onRepairHint: (kind: Parameters<DesktopSelfRepair["hint"]>[0]) =>
      ctx.aux.desktopSelfRepair?.hint(kind),
  };
}

/** He is about to say something to her: whichever daemon answers may get her brain ready. */
export function tellMessageComing(
  daemon: Pick<AstraDaemon, "getBrainWarmUp"> | null,
  attached: Pick<AttachedDaemonClient, "messageComing"> | null,
): void {
  // An older daemon does not know the call, and one gone away is told of elsewhere.
  if (attached) void attached.messageComing().catch(() => undefined);
  else daemon?.getBrainWarmUp().soon();
}

export function buildDesktopIpcCoreAccessors(ctx: {
  getDaemon: () => AstraDaemon | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  getAttachedPresence: () => AttachedPresenceSnapshot | null;
  resetTyped: () => void;
  noteTyped: () => void;
}) {
  const daemon = ctx.getDaemon();
  const attachedPresence = ctx.getAttachedPresence();
  return {
    resetTyped: ctx.resetTyped,
    noteTyped: ctx.noteTyped,
    messageComing: () => tellMessageComing(ctx.getDaemon(), ctx.getAttachedClient()),
    askBrainDownload: brainDownloadDoor({
      engine: () => ctx.getDaemon()?.getEngine() ?? null,
      attachedClient: ctx.getAttachedClient,
    }),
    brain: () => ctx.getDaemon()?.getBrain() ?? null,
    clearFastFollowUps: () => ctx.getDaemon()?.getFastFollowUps()?.clear(),
    archive: () => ctx.getDaemon()?.getArchive() ?? null,
    agenda: () => ctx.getDaemon()?.getAgenda() ?? null,
    sight: () => ctx.getDaemon()?.getSight() ?? null,
    exclusionPolicy: () => ctx.getDaemon()?.getMemoryStore()?.getExclusionPolicy() ?? null,
    quarantinedReader: () => ctx.getDaemon()?.getBrain()?.getQuarantinedReader() ?? null,
    initiative: () => ctx.getDaemon()?.getInitiative() ?? null,
    attachedClient: ctx.getAttachedClient,
    workspaceDir:
      daemon?.getEnvironment()?.workspace ?? attachedPresence?.workspaceDir ?? workspaceDir(),
    privateDirs: herPrivateDirs(),
  };
}

export interface StartupWindowCoordinator {
  onSecondInstance(): void;
  markStartupWindowReady(createInitialWindow: (opts: { forceShow: boolean }) => void): void;
  isReady(): boolean;
  hasPendingFocus(): boolean;
}

/**
 * Coordinates single-instance launches during async startup so a second launch arriving before
 * the initial stage window exists focuses the single window once ready instead of spawning an
 * orphan always-on-top BaseWindow (or creating a stage window while the vault is locked).
 */
export function createStartupWindowCoordinator(ctx: {
  hasLiveMainWindow: () => boolean;
  isLockedEncryption: () => boolean;
  isQuitting: () => boolean;
  showWindow: (focusInput: boolean) => void;
}): StartupWindowCoordinator {
  let startupReady = false;
  let pendingFocusRequest = false;
  return {
    onSecondInstance(): void {
      if (ctx.isQuitting()) return;
      if (ctx.isLockedEncryption()) {
        if (ctx.hasLiveMainWindow()) ctx.showWindow(true);
        return;
      }
      if (!startupReady) {
        pendingFocusRequest = true;
        return;
      }
      ctx.showWindow(true);
    },
    markStartupWindowReady(createInitialWindow: (opts: { forceShow: boolean }) => void): void {
      const shouldFocus = pendingFocusRequest;
      pendingFocusRequest = false;
      startupReady = true;
      if (!ctx.hasLiveMainWindow()) {
        createInitialWindow({ forceShow: shouldFocus });
      }
      if (shouldFocus && ctx.hasLiveMainWindow()) {
        ctx.showWindow(true);
      }
    },
    isReady: () => startupReady,
    hasPendingFocus: () => pendingFocusRequest,
  };
}

export function registerAppLifecycleGuards(ctx: {
  isLockedEncryption: () => boolean;
  isQuitting: () => boolean;
  setQuitting: (quitting: boolean) => void;
  showWindow: (focusInput: boolean) => void;
  showLockedWindow?: () => void;
  onSecondInstance?: () => void;
}): void {
  app.on("second-instance", () => {
    if (ctx.isLockedEncryption()) {
      ctx.showLockedWindow?.();
      return;
    }
    if (ctx.onSecondInstance) ctx.onSecondInstance();
    else ctx.showWindow(true);
  });
  app.on("window-all-closed", () => {
    if (ctx.isLockedEncryption() && !ctx.isQuitting()) app.quit();
  });
  const handleTerminationSignal = (): void => {
    if (ctx.isQuitting()) return;
    ctx.setQuitting(true);
    // When booted with locked encryption, no daemon/voice runtime was initialized;
    // tear down open windows and exit cleanly with code 0 instead of hanging on SIGTERM.
    if (ctx.isLockedEncryption()) {
      for (const win of BaseWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.destroy();
      }
      app.exit(0);
      return;
    }
    app.quit();
  };
  process.once("SIGTERM", handleTerminationSignal);
  process.once("SIGINT", handleTerminationSignal);
  app.on("before-quit", () => {
    ctx.setQuitting(true);
  });
}

export function initDesktopKeyringAndBrowserDeck(ctx: {
  aux: MainAuxState;
  getMainWindow: () => BaseWindow | null;
  isQuitting: () => boolean;
  sendToWindow: (channel: string, payload?: unknown) => void;
}) {
  ctx.aux.browserDeck = new BrowserDeck({
    onNeedsHuman: (message) => {
      const mainWindow = ctx.getMainWindow();
      if (mainWindow && !mainWindow.isVisible()) mainWindow.showInactive();
      ctx.sendToWindow("brain:event", { type: "caution", message } satisfies BrainEvent);
    },
    isQuitting: ctx.isQuitting,
  });

  const keystoreDir = join(app.getPath("userData"), "keystore");
  const unifiedKeyring = resolveUnifiedDesktopKeyring({
    dataDir: dataDir(),
    keystoreDir,
    safeStorage,
  });
  if (unifiedKeyring.notice) {
    console.info("[keyring]", unifiedKeyring.notice);
  }
  ctx.aux.recoveryKeyringCtx = {
    ...(unifiedKeyring.keyring ? { keyring: unifiedKeyring.keyring } : {}),
    secretBackend: unifiedKeyring.secretBackend,
  };
  return unifiedKeyring;
}

export function dispatchContinuityHandoffOnLock(ctx: {
  config: ConfigStore;
  attachedMode: boolean;
  attachedClient: AttachedDaemonClient | null;
  daemon: AstraDaemon | null;
  hasOsBus: boolean;
  reason: string;
}): void {
  if (!ctx.config.value.tier10.sessionContinuity && !ctx.config.value.devices.station) return;
  if (ctx.attachedMode && ctx.attachedClient) {
    void ctx.attachedClient
      .call("continuity.handoff", {
        from: "desktop",
        to: "mobile",
        reason: ctx.reason,
        allowMinimalPinnedMissionOnly: true,
      })
      .catch((error: unknown) => console.warn("[continuity] handoff failed:", error));
    return;
  }
  // When embedded `daemon` has an active `osBus`, `osBus.setScreenLocked(true)` above already
  // triggered `handoffContinuity.onPcLocked(...)` once; never create a duplicate ticket here.
  if (ctx.hasOsBus) return;
  const handler = ctx.daemon?.getRegisteredRpcHandler("continuity.handoff");
  if (!handler) return;
  void Promise.resolve(
    handler(
      { from: "desktop", to: "mobile", reason: ctx.reason, allowMinimalPinnedMissionOnly: true },
      { emitEvent: () => undefined },
    ),
  ).catch((error: unknown) => console.warn("[continuity] handoff failed:", error));
}

export function dispatchContinuityWakeOnUnlock(ctx: {
  config: ConfigStore;
  attachedMode: boolean;
  attachedClient: AttachedDaemonClient | null;
  daemon: AstraDaemon | null;
}): void {
  if (!ctx.config.value.tier10.sessionContinuity && !ctx.config.value.devices.station) return;
  if (ctx.attachedMode && ctx.attachedClient) {
    void ctx.attachedClient
      .call("continuity.wake", { screenLocked: false })
      .catch((error: unknown) => console.warn("[continuity] wake failed:", error));
    return;
  }
  const handler = ctx.daemon?.getRegisteredRpcHandler("continuity.wake");
  if (!handler) return;
  void Promise.resolve(
    handler({ screenLocked: false }, { emitEvent: () => undefined }),
  ).catch((error: unknown) => console.warn("[continuity] wake failed:", error));
}

export function probeLinuxXdgPortalIfNeeded(
  linuxDesktopEnv: LinuxDesktopEnvironment | null,
  daemon: AstraDaemon | null,
  aux: MainAuxState,
): void {
  if (process.platform === "linux" && !linuxDesktopEnv?.isKdeWayland && daemon) {
    void daemon
      .getPortalAdapter()
      ?.probe()
      .then((caps) => {
        aux.cachedPortalNotice = summarizeXdgPortalCapabilities(caps);
      })
      .catch(() => undefined);
  }
}

export async function reopenSavedCharacterBundle(
  config: ConfigStore,
  modelFiles: ModelFiles,
): Promise<void> {
  if (config.value.characterBundle && existsSync(config.value.characterBundle)) {
    await modelFiles.switchCharacterBundle(config.value.characterBundle).catch((error: unknown) => {
      console.warn("[character-bundle] could not reopen saved bundle; using default avatar:", error);
    });
  }
}
