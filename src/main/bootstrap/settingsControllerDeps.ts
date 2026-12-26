import { join } from "node:path";
import { app, safeStorage } from "electron";
import type { ConfigStore } from "../../core/config.ts";
import type { CrashpadSummary } from "../../core/crashSummary.ts";
import type {
  ErasureCascadeExecutionResult,
  ErasureCascadePreviewResult,
  ErasureCascadeReceipt,
} from "../../core/erasureCascade.ts";
import type { SafeModeRollbackNotice } from "../../core/signedUpdater.ts";
import {
  EncryptedStore,
  type KeyUnavailableError,
  type KeyringSecretBackend,
} from "../../core/encryptedStore.ts";
import {
  quarantineLockedDataDir,
  recoverEncryptedStoreAccess,
} from "../../core/keyRecovery.ts";
import type { LanguageCode } from "../../core/languages.ts";
import { dataDir, workspaceDir } from "../../core/paths.ts";
import { clearMixedRestoreWarning } from "../../core/profileBackup.ts";
import { PASSPHRASE_ENV, type LocalSecretBackendProbe } from "../../core/secrets.ts";
import type { ConfigRedactionSource } from "../../core/supportBundle.ts";
import type {
  AttachedDaemonClient,
  AttachedPresenceSnapshot,
} from "../../daemon/attachedClient.ts";
import type { AstraDaemon } from "../../daemon/runtime.ts";
import type {
  CustomBrainDownloadProgressView,
  CustomBrainRpcMap,
  CustomBrainRpcMethod,
} from "../../shared/customBrainIpc.ts";
import type {
  AppState,
  LiveSubtitlesStatus,
  PerchStatus,
  StageEmbodimentConfig,
  StageNeuralAnimationTelemetry,
  SyncSettingsSummaryView,
  WebcamPresenceStatus,
} from "../../shared/ipc.ts";
import {
  NATIVE_VOICE_IPC_CHANNELS,
  type MicHotplugState,
} from "../../shared/nativeVoiceIpc.ts";
import type { FasterRepliesView } from "../../shared/fasterReplies.ts";
import { createOffTacticalOfficerStatus } from "../../shared/tacticalOfficer.ts";
import { createOffWindowsAgentPlatformStatus } from "../../shared/windowsAgentPlatform.ts";
import type { HearingTimeline } from "../hearingTimeline.ts";
import type { LinuxDesktopEnvironment } from "../kwin.ts";
import { readRepairList } from "../missionControlIpc.ts";
import type { PageLookController } from "../pageLook.ts";
import { resolveUnifiedDesktopKeyring } from "../safeStorageKeyring.ts";
import {
  forwardSelfRepair,
  type SettingsController,
  type SettingsIpcDeps,
} from "../settingsIpc.ts";
import type { StoriesAccess } from "../storiesIpc.ts";
import type { VoiceController } from "../voiceControl.ts";

export interface SettingsControllerDepsContext {
  appOrigin: string;
  config: ConfigStore;
  hearing: HearingTimeline;
  voice: VoiceController;
  storiesInApp: StoriesAccess;
  linuxDesktopEnv: LinuxDesktopEnvironment | null;
  getDaemon: () => AstraDaemon | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  isAttachedMode: () => boolean;
  getAttachedPresence: () => AttachedPresenceSnapshot | null;
  getSettingsController: () => SettingsController;
  getCachedPortalNotice: () => string | null;
  getRecentErrors: () => string[];
  getCrashpadSummaries?: () => Promise<readonly CrashpadSummary[]>;
  getSafeModeRollbackNotice?: () => SafeModeRollbackNotice | null;
  getLockedEncryptionError: () => KeyUnavailableError | null;
  setLockedEncryptionError: (err: KeyUnavailableError | null) => void;
  getRecoveryKeyringCtx: () => {
    keyring?: KeyringSecretBackend;
    secretBackend: LocalSecretBackendProbe;
  } | null;
  setRecoveryKeyringCtx: (ctx: {
    keyring?: KeyringSecretBackend;
    secretBackend: LocalSecretBackendProbe;
  }) => void;
  getPassphraseForRelaunch: () => string | null;
  setPassphraseForRelaunch: (value: string | null) => void;
  setQuitting: (quitting: boolean) => void;
  isFullscreenGameActive: () => boolean;
  isStageYieldLowPower: () => boolean;
  setAvatarStudioStageYielded: (yielded: boolean) => void;
  getLatestMicHotplugState: () => MicHotplugState | null;
  chooseBrain: (choice: string) => void;
  chooseLean: (lean: boolean) => void;
  chooseLanguage: (language: LanguageCode) => void;
  setHandsOff: (off: boolean) => Promise<void>;
  forgetConversations: () => Promise<void>;
  showLearned: () => Promise<void>;
  showActions: () => Promise<void>;
  showSelfCheck: () => Promise<void>;
  runSelfCheck: SettingsIpcDeps["runSelfCheck"];
  applyHotkeys: () => { failed: string[] };
  pageLook: PageLookController;
  applyStageOptions: (options?: { preserveFocus?: boolean }) => void;
  readStageEmbodimentConfig: () => StageEmbodimentConfig;
  getStageNeuralAnimationStatus: () => StageNeuralAnimationTelemetry;
  showWindow: (focusInput: boolean) => void;
  importModel: () => Promise<void>;
  getEffectiveWebcamStatus: () => WebcamPresenceStatus;
  getEffectivePerchStatus: () => PerchStatus;
  getEffectiveSubtitlesStatus: () => LiveSubtitlesStatus;
  syncLiveSubtitles: () => void;
  loadAndBindCharacterBundle: (bundlePath: string) => Promise<{ name: string }>;
  loadModelBundle: () => Promise<void>;
  interruptBrain: () => void;
  gameOnCard: () => Promise<string | null>;
  sendCustomBrainTelemetry: () => void;
  collectDesktopRedactionExtras: () => Pick<
    ConfigRedactionSource,
    "ideBridge" | "wasmPlugins" | "station" | "publisherKeys"
  >;
  readRepairListRpc: () => Promise<unknown>;
  syncDesktopCursorGazeTimer: () => void;
  appState: (showNotice: boolean) => AppState;
  sendPresence: () => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
  rebuildTrayMenu: () => void;
}

export function buildSettingsControllerDeps(
  ctx: SettingsControllerDepsContext,
): Omit<SettingsIpcDeps, "onAmbientPresenceChanged" | "latestTtfaMs"> {
  const { config, voice } = ctx;
  let cachedAttachedSyncStatus: SyncSettingsSummaryView | null = null;
  let syncStatusError: string | null = null;

  const sanitizeSyncStatus = (raw: Record<string, unknown>): SyncSettingsSummaryView => {
    const rawPeers = Array.isArray(raw["peers"]) ? raw["peers"] : [];
    const peers = rawPeers
      .filter((p): p is Record<string, unknown> => typeof p === "object" && p !== null)
      .map((peer) => ({
        nodeId: String(peer["nodeId"] ?? ""),
        label: String(peer["label"] ?? ""),
        endpoint: String(peer["endpoint"] ?? ""),
        fingerprint: String(peer["fingerprint"] ?? ""),
        pairedAt: String(peer["pairedAt"] ?? ""),
        lastSyncedAt: typeof peer["lastSyncedAt"] === "string" ? peer["lastSyncedAt"] : null,
      }));
    const activeCode =
      typeof raw["activeCode"] === "object" && raw["activeCode"] !== null
        ? (raw["activeCode"] as SyncSettingsSummaryView["activeCode"])
        : null;
    const pendingIncoming =
      typeof raw["pendingIncoming"] === "object" && raw["pendingIncoming"] !== null
        ? (raw["pendingIncoming"] as SyncSettingsSummaryView["pendingIncoming"])
        : null;
    const pendingOutgoing =
      typeof raw["pendingOutgoing"] === "object" && raw["pendingOutgoing"] !== null
        ? (raw["pendingOutgoing"] as SyncSettingsSummaryView["pendingOutgoing"])
        : null;
    return {
      initialized: raw["initialized"] === true,
      nodeId: typeof raw["nodeId"] === "string" ? raw["nodeId"] : null,
      fingerprint: typeof raw["fingerprint"] === "string" ? raw["fingerprint"] : null,
      pairedPeers: typeof raw["pairedPeers"] === "number" ? raw["pairedPeers"] : peers.length,
      peers,
      recordCount: typeof raw["recordCount"] === "number" ? raw["recordCount"] : 0,
      lastSyncAt: typeof raw["lastSyncAt"] === "string" ? raw["lastSyncAt"] : null,
      listenerEnabled:
        typeof raw["listenerEnabled"] === "boolean"
          ? raw["listenerEnabled"]
          : config.value.listeners.sync.enabled,
      listenerRunning: raw["listenerRunning"] === true,
      listenerUrl: typeof raw["listenerUrl"] === "string" ? raw["listenerUrl"] : null,
      listenerHost:
        typeof raw["listenerHost"] === "string"
          ? raw["listenerHost"]
          : config.value.listeners.sync.host,
      listenerPort:
        typeof raw["listenerPort"] === "number"
          ? raw["listenerPort"]
          : config.value.listeners.sync.port,
      listenerLanOptIn:
        typeof raw["listenerLanOptIn"] === "boolean"
          ? raw["listenerLanOptIn"]
          : config.value.listeners.sync.lanOptIn,
      listenerError: typeof raw["listenerError"] === "string" ? raw["listenerError"] : null,
      activeCode,
      pendingIncoming,
      pendingOutgoing,
    };
  };

  return {
    appOrigin: ctx.appOrigin,
    config,
    engine: () => ctx.getDaemon()?.getEngine() ?? null,
    memoryStore: () => ctx.getDaemon()?.getMemoryStore() ?? null,
    archive: () => ctx.getDaemon()?.getArchive() ?? null,
    traces: {
      list: () => ctx.getDaemon()?.traces.list() ?? [],
      clear: () => ctx.getDaemon()?.traces.clear(),
    } as never,
    noticeWatch: () => ctx.getDaemon()?.getNoticeWatch() ?? null,
    initiative: () => ctx.getDaemon()?.getInitiative() ?? null,
    reach: () => ctx.getDaemon()?.getReach() ?? null,
    mcpHub: () => ctx.getDaemon()?.getMcpHub() ?? null,
    visionSidecar: () => ctx.getDaemon()?.getVisionSidecar() ?? null,
    board: () => ctx.getDaemon()?.getMissionBoard() ?? null,
    approveMissionRecovery: (missionId, proposalId) => {
      const daemon = ctx.getDaemon();
      const attachedClient = ctx.getAttachedClient();
      return daemon
        ? daemon.approveMissionRecoveryProposal(missionId, proposalId, { from: "pc" })
        : attachedClient
          ? attachedClient.call<{ ok: boolean; reason?: string }>("mission.approveRecoveryProposal", {
              missionId,
              proposalId,
            })
          : Promise.resolve({ ok: false, reason: "Mission board is not initialized." });
    },
    rejectMissionRecovery: (missionId, proposalId) => {
      const daemon = ctx.getDaemon();
      const attachedClient = ctx.getAttachedClient();
      return daemon
        ? daemon.rejectMissionRecoveryProposal(missionId, proposalId, { from: "pc" })
        : attachedClient
          ? attachedClient
              .call<{ ok: boolean }>("mission.rejectRecoveryProposal", { missionId, proposalId })
              .then((r) => r.ok)
          : Promise.resolve(false);
    },
    searchBudget: () => ctx.getDaemon()?.getSearchBudget() ?? null,
    designedVoices: () => voice.designedVoices(),
    sayWord: (shown, voiceText, heardAs) => voice.sayWord(shown, voiceText, heardAs),
    fullVoiceReady: () => voice.fullVoiceReady(),
    createVoice: () => voice.createVoice(),
    chooseBrain: ctx.chooseBrain,
    whenBrainIdle: async () => ctx.getDaemon()?.getBrain()?.whenIdle(),
    chooseLean: ctx.chooseLean,
    chooseLanguage: ctx.chooseLanguage,
    chooseVoice: (voiceEngine, design) => voice.chooseVoice(voiceEngine, design),
    setHandsOff: ctx.setHandsOff,
    forgetConversations: ctx.forgetConversations,
    showLearned: ctx.showLearned,
    showActions: ctx.showActions,
    showSelfCheck: ctx.showSelfCheck,
    runSelfCheck: ctx.runSelfCheck,
    desktopSessionNotice: () => {
      const parts = [ctx.linuxDesktopEnv?.notice, ctx.getCachedPortalNotice()].filter(
        (s): s is string => typeof s === "string" && s.length > 0,
      );
      return parts.length > 0 ? parts.join(" ") : null;
    },
    recentErrors: () => ctx.getRecentErrors(),
    crashpadSummaries: () => ctx.getCrashpadSummaries?.() ?? Promise.resolve([]),
    safeModeStatus: () => {
      const sm = ctx.getDaemon()?.getSafeModeStatus();
      const attachedPresence = ctx.getAttachedPresence();
      const rbNotice = ctx.getSafeModeRollbackNotice?.();
      if (rbNotice?.active) {
        return {
          active: true,
          consecutiveCrashes: rbNotice.consecutiveRapidCrashes,
          reason: rbNotice.reason,
        };
      }
      return {
        active: sm?.safeMode ?? attachedPresence?.safeMode ?? false,
        consecutiveCrashes: sm?.consecutiveCrashes ?? attachedPresence?.consecutiveCrashes ?? 0,
        reason: sm?.reason ?? attachedPresence?.safeModeReason ?? null,
      };
    },
    clearSafeMode: async () => {
      const daemon = ctx.getDaemon();
      await daemon?.getStartupGuard()?.exitSafeMode();
      if (config.value.notices.read) daemon?.getNoticeWatch()?.start();
      const reach = daemon?.getReach();
      await reach?.start();
      const abilities = await reach?.hands.abilities().catch(() => null);
      if (abilities) ctx.getSettingsController().setHandsAbilities(abilities);
      ctx.rebuildTrayMenu();
    },
    applyHotkeys: ctx.applyHotkeys,
    pageLook: ctx.pageLook,
    applyStageOptions: ctx.applyStageOptions,
    getStageEmbodimentConfig: () => ctx.readStageEmbodimentConfig(),
    getNeuralAnimationStatus: () => ctx.getStageNeuralAnimationStatus(),
    beforeProfileRestore: async () => {
      const daemon = ctx.getDaemon();
      await daemon?.getActionLog()?.flush().catch(() => undefined);
      await daemon?.quiesceForProfileReplace();
    },
    relaunchAfterRestore: () => {
      ctx.setQuitting(true);
      const passphraseForRelaunch = ctx.getPassphraseForRelaunch();
      if (passphraseForRelaunch !== null) process.env[PASSPHRASE_ENV] = passphraseForRelaunch;
      app.relaunch();
      app.exit(0);
    },
    encryptedStore: () => ctx.getDaemon()?.getEncryptedStore() ?? null,
    restoreMixedStateWarning: () => ctx.getDaemon()?.getRestoreMixedStateWarning() ?? null,
    dismissRestoreMixedStateWarning: async () => {
      const targetDir = ctx.getDaemon()?.getDataDir() ?? dataDir();
      await clearMixedRestoreWarning(targetDir);
    },
    encryptionLockState: () => {
      const err = ctx.getLockedEncryptionError();
      return err
        ? {
            locked: true,
            reason: err.reason,
            message: err.message,
            existingCiphertextFiles: [...err.existingCiphertextFiles],
            dataDir: err.dataDir,
          }
        : null;
    },
    recoveryTargetKeyring: () => ctx.getRecoveryKeyringCtx(),
    retryUnlockEncryption: async () => {
      const targetDir = ctx.getLockedEncryptionError()?.dataDir || dataDir();
      const keystoreDir = join(app.getPath("userData"), "keystore");
      const resolved = resolveUnifiedDesktopKeyring({
        dataDir: targetDir,
        keystoreDir,
        safeStorage,
      });
      ctx.setRecoveryKeyringCtx({
        ...(resolved.keyring ? { keyring: resolved.keyring } : {}),
        secretBackend: resolved.secretBackend,
      });
      try {
        const candidate = new EncryptedStore({
          dataDir: targetDir,
          ...(resolved.keyring ? { keyring: resolved.keyring } : {}),
          secretBackend: resolved.secretBackend,
        });
        candidate.verifyKeyAccess();
        ctx.setLockedEncryptionError(null);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    recoverEncryptionAccess: async (input) => {
      const targetDir = ctx.getLockedEncryptionError()?.dataDir || dataDir();
      const keystoreDir = join(app.getPath("userData"), "keystore");
      const resolved = resolveUnifiedDesktopKeyring({
        dataDir: targetDir,
        keystoreDir,
        safeStorage,
      });
      ctx.setRecoveryKeyringCtx({
        ...(resolved.keyring ? { keyring: resolved.keyring } : {}),
        secretBackend: resolved.secretBackend,
      });
      try {
        const recovered = await recoverEncryptedStoreAccess({
          dataDir: targetDir,
          recoveryKey: input.recoveryKey,
          recoveryPassphrase: input.recoveryPassphrase,
          ...(input.slip39Shards ? { slip39Shards: input.slip39Shards } : {}),
          ...(input.slip39Passphrase !== undefined
            ? { slip39Passphrase: input.slip39Passphrase }
            : {}),
          ...(input.newPassphrase ? { newPassphrase: input.newPassphrase } : {}),
          ...(resolved.keyring ? { keyring: resolved.keyring } : {}),
          secretBackend: resolved.secretBackend,
        });
        ctx.setLockedEncryptionError(null);
        if (recovered.passphraseSet && input.newPassphrase) {
          ctx.setPassphraseForRelaunch(input.newPassphrase);
        } else if (
          !recovered.reboundToKeyring &&
          recovered.method === "passphrase" &&
          input.recoveryPassphrase
        ) {
          ctx.setPassphraseForRelaunch(input.recoveryPassphrase);
        }
        return {
          ok: true,
          method: recovered.method,
          reboundToKeyring: recovered.reboundToKeyring,
          passphraseSet: recovered.passphraseSet,
          ...(recovered.setAside ? { setAside: recovered.setAside } : {}),
        };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    quarantineLockedData: async (confirmText) => {
      if (confirmText.trim() !== "RESET") {
        return { ok: false, error: 'Type "RESET" to confirm moving locked data to quarantine.' };
      }
      const targetDir = ctx.getLockedEncryptionError()?.dataDir || dataDir();
      try {
        const res = await quarantineLockedDataDir(targetDir, { confirmQuarantine: true });
        ctx.setLockedEncryptionError(null);
        return { ok: true, quarantineDir: res.quarantineDir, movedFiles: res.movedFiles };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    showAvatarWindow: () => ctx.showWindow(false),
    importModel: ctx.importModel,
    webcamPresenceStatus: () => ctx.getEffectiveWebcamStatus(),
    windowPerchingStatus: () => ctx.getEffectivePerchStatus(),
    liveSubtitlesStatus: () => ctx.getEffectiveSubtitlesStatus(),
    onLiveSubtitlesChanged: () => {
      ctx.syncLiveSubtitles();
      ctx.sendToWindow("app:state", ctx.appState(false));
      ctx.sendPresence();
      ctx.rebuildTrayMenu();
    },
    tacticalOfficerStatus: () =>
      ctx.getDaemon()?.getTacticalOfficerStatus() ??
      createOffTacticalOfficerStatus(config.value.tacticalOfficer),
    onTacticalOfficerChanged: async () => {
      const status = await ctx.getDaemon()?.syncTacticalOfficerFromConfig();
      if (status) {
        ctx.getSettingsController().sendTacticalStatus(status);
        ctx.sendToWindow("stage:tactical-telemetry", status);
      }
    },
    windowsAgentPlatform: () => ctx.getDaemon()?.getWindowsAgentPlatform() ?? null,
    windowsAgentPlatformStatus: () =>
      ctx.getDaemon()?.getWindowsAgentPlatformStatus() ??
      createOffWindowsAgentPlatformStatus(config.value.windowsAgentPlatform),
    onWindowsAgentPlatformChanged: async () => {
      const status = await ctx.getDaemon()?.syncWindowsAgentPlatformFromConfig();
      if (status) {
        ctx.getSettingsController().sendWindowsAgentStatus(status);
        ctx.sendToWindow("stage:windows-agent-telemetry", status);
      }
    },
    loadCharacterBundle: ctx.loadAndBindCharacterBundle,
    onCharacterChanged: () => {
      ctx.getDaemon()?.getBrain()?.markInstructionsDirty();
      ctx.rebuildTrayMenu();
    },
    onMemoryChanged: () => {
      ctx.getDaemon()?.getBrain()?.markInstructionsDirty();
    },
    onCharacterReset: async () => {
      await ctx.loadModelBundle();
      ctx.sendToWindow("app:state", ctx.appState(false));
    },
    onInferenceChanged: async () => {
      ctx.interruptBrain();
      const daemon = ctx.getDaemon();
      await daemon?.getBrain()?.whenIdle();
      await daemon?.getEngine()?.setInferenceBackend(config.value.inference);
      daemon?.syncRoutingAndOfflineFromConfig();
      ctx.sendToWindow("app:state", ctx.appState(false));
      ctx.rebuildTrayMenu();
    },
    listenersStatus: () =>
      ctx.getDaemon()?.getListenersStatus() ?? {
        localApi: {
          enabled: config.value.listeners.localApi.enabled,
          running: false,
          host: config.value.listeners.localApi.host,
          port: config.value.listeners.localApi.port,
          baseUrl: null,
          error: null,
        },
        mcpServer: {
          enabled: config.value.listeners.mcpServer.enabled,
          running: false,
          host: config.value.listeners.mcpServer.host,
          port: config.value.listeners.mcpServer.port,
          baseUrl: null,
          error: null,
        },
        a2a: {
          enabled: config.value.listeners.a2a.enabled,
          running: false,
          host: config.value.listeners.a2a.host,
          port: config.value.listeners.a2a.port,
          baseUrl: null,
          lanOptIn: config.value.listeners.a2a.lanOptIn,
          error: null,
        },
        wyoming: {
          enabled: config.value.listeners.wyoming.enabled,
          running: false,
          host: config.value.listeners.wyoming.host,
          port: config.value.listeners.wyoming.port,
          baseUrl: null,
          lanOptIn: config.value.listeners.wyoming.lanOptIn,
          error: null,
        },
        sync: {
          enabled: config.value.listeners.sync.enabled,
          running: false,
          host: config.value.listeners.sync.host,
          port: config.value.listeners.sync.port,
          baseUrl: null,
          lanOptIn: config.value.listeners.sync.lanOptIn,
          error: null,
        },
      },
    onListenersChanged: async () => {
      await ctx.getDaemon()?.syncListenersFromConfig();
    },
    connectorManager: () => ctx.getDaemon()?.getConnectorManager() ?? null,
    onConnectorsChanged: async () => {
      await ctx.getDaemon()?.syncConnectorsFromConfig();
    },
    dreamingStatus: () =>
      ctx.getDaemon()?.getDreamingStatus() ?? {
        enabled: config.value.tier10.nightlyHygiene === true,
        localOnly: true,
        running: false,
        lastCheckedAt: null,
        lastReport: null,
      },
    memoryDreamer: () => ctx.getDaemon()?.getMemoryDreamer() ?? null,
    skillEvolutionController: () =>
      ctx.getDaemon()?.getEvolutionSdft().getSkillEvolutionController() ?? null,
    onDreamingChanged: () => {
      ctx.getDaemon()?.syncRoutingAndOfflineFromConfig();
    },
    runDreamingNow: async () => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.runDreamingNow();
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) return attachedClient.call("dreaming.run");
      throw new Error("AstraDaemon is not running.");
    },
    offlineState: () => ctx.getDaemon()?.getOfflineCoordinator()?.getState() ?? null,
    onOfflineChanged: () => {
      ctx.getDaemon()?.syncRoutingAndOfflineFromConfig();
    },
    onSelfRepairChanged: () =>
      forwardSelfRepair(ctx.isAttachedMode() ? ctx.getAttachedClient() : null, config),
    checkConnectivity: async () => {
      const coord = ctx.getDaemon()?.getOfflineCoordinator();
      if (coord) return coord.checkConnectivity({ forceProbe: true });
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) return attachedClient.call("offline.check");
      return null;
    },
    replayOfflineOutbox: async () => {
      const coord = ctx.getDaemon()?.getOfflineCoordinator();
      if (coord) return coord.replayOutbox();
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) return attachedClient.call("offline.replayOutbox");
      return { replayed: 0, failed: 0, remaining: 0, skippedOffline: false };
    },
    syncStatus: () => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.getSyncStatus();
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient && cachedAttachedSyncStatus) {
        return cachedAttachedSyncStatus;
      }
      if (!attachedClient) {
        cachedAttachedSyncStatus = null;
        syncStatusError = null;
      }
      return {
        initialized: false,
        nodeId: null,
        fingerprint: null,
        pairedPeers: 0,
        peers: [],
        recordCount: 0,
        lastSyncAt: null,
        listenerEnabled: config.value.listeners.sync.enabled,
        listenerRunning: false,
        listenerUrl: null,
        listenerHost: config.value.listeners.sync.host,
        listenerPort: config.value.listeners.sync.port,
        listenerLanOptIn: config.value.listeners.sync.lanOptIn,
        listenerError: syncStatusError,
        activeCode: null,
        pendingIncoming: null,
        pendingOutgoing: null,
      };
    },
    refreshSyncStatus: async () => {
      const daemon = ctx.getDaemon();
      if (daemon) {
        syncStatusError = null;
        return daemon.getSyncStatus();
      }
      const attachedClient = ctx.getAttachedClient();
      if (!attachedClient) {
        cachedAttachedSyncStatus = null;
        syncStatusError = null;
        return null;
      }
      try {
        const raw = await attachedClient.call<Record<string, unknown>>("sync.status");
        cachedAttachedSyncStatus = sanitizeSyncStatus(raw ?? {});
        syncStatusError = null;
        return cachedAttachedSyncStatus;
      } catch (error) {
        cachedAttachedSyncStatus = null;
        syncStatusError = error instanceof Error ? error.message : String(error);
        throw error;
      }
    },
    syncPairBegin: async () => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.getSyncPairing().begin({ requireLocalConfirm: true });
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) {
        return attachedClient.call("sync.pairBegin", { requireLocalConfirm: true });
      }
      throw new Error("AstraDaemon is not running.");
    },
    syncPairCancel: async () => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.cancelSyncPairingIfActive();
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) {
        const res = await attachedClient.call<{ cancelled?: boolean }>("sync.pairCancel");
        return res?.cancelled === true;
      }
      return false;
    },
    syncPairConfirmIncoming: async (nodeId) => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.getSyncPairing().confirmIncoming(nodeId);
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) {
        return attachedClient.call("sync.pairConfirmIncoming", { nodeId });
      }
      throw new Error("AstraDaemon is not running.");
    },
    syncPairRejectIncoming: async (nodeId) => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.getSyncPairing().rejectIncoming(nodeId);
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) {
        const res = await attachedClient.call<{ rejected?: boolean }>(
          "sync.pairRejectIncoming",
          nodeId ? { nodeId } : {},
        );
        return res?.rejected === true;
      }
      return false;
    },
    syncPairJoinStart: async (input) => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.getSyncPairing().startJoin(input);
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) {
        return attachedClient.call("sync.pairJoinStart", {
          endpoint: input.endpoint,
          code: input.code,
          ...(input.label ? { label: input.label } : {}),
        });
      }
      throw new Error("AstraDaemon is not running.");
    },
    syncPairJoinConfirm: async (ticket) => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.getSyncPairing().confirmJoin(ticket);
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) {
        return attachedClient.call("sync.pairJoinConfirm", { ticket });
      }
      throw new Error("AstraDaemon is not running.");
    },
    syncPairJoinCancel: async (ticket) => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.getSyncPairing().cancelJoin(ticket);
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) {
        const res = await attachedClient.call<{ cancelled?: boolean }>(
          "sync.pairJoinCancel",
          ticket ? { ticket } : {},
        );
        return res?.cancelled === true;
      }
      return false;
    },
    syncRunNow: async () => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.runSyncNow();
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) {
        return attachedClient.call("sync.run");
      }
      throw new Error("AstraDaemon is not running.");
    },
    syncUnpairPeer: async (peerId) => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.revokeSyncPeer(peerId);
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) {
        return attachedClient.call("sync.revokePeer", { peerId });
      }
      throw new Error("AstraDaemon is not running.");
    },
    revokeDeviceEverywhere: async (deviceId, opts) => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.revokeDeviceEverywhere(deviceId, opts);
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) {
        return attachedClient.call("devices.revokeEverywhere", {
          deviceId,
          ...(opts?.reason ? { reason: opts.reason } : {}),
        });
      }
      throw new Error("AstraDaemon is not running.");
    },
    listSkills: async () => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.listSkills();
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) return attachedClient.call("skills.list");
      return [];
    },
    previewMigration: async (input) => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.previewMigration(input);
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) {
        return attachedClient.call("migration.preview", {
          from: input.from,
          ...(input.sourceDir ? { sourceDir: input.sourceDir } : {}),
        });
      }
      throw new Error("AstraDaemon is not running.");
    },
    applyMigration: async (input) => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.applyMigration(input);
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) {
        return attachedClient.call("migration.apply", {
          from: input.from,
          ...(input.sourceDir ? { sourceDir: input.sourceDir } : {}),
          applySoul: input.applySoul === true,
          applyMemories: input.applyMemories === true,
          applyMcpServers: input.applyMcpServers === true,
        });
      }
      throw new Error("AstraDaemon is not running.");
    },
    detectGameOnCard: ctx.gameOnCard,
    recall: () => ctx.getDaemon()?.getRecall() ?? null,
    allowRecallModel: async () => {
      const daemon = ctx.getDaemon();
      if (daemon) {
        await daemon.allowRecallModelDownload();
        return;
      }
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) {
        await attachedClient.call("model.recall.allow");
        return;
      }
      throw new Error("AstraDaemon is not running.");
    },
    helperModels: () => ctx.getDaemon()?.helperModelStatus(),
    allowHelperModel: async (key) => {
      const daemon = ctx.getDaemon();
      if (daemon) {
        await daemon.allowHelperModelDownload([key]);
        ctx.syncLiveSubtitles();
        return;
      }
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) {
        await attachedClient.call("model.helper.allow", { models: [key] });
        ctx.syncLiveSubtitles();
        return;
      }
      await config.update({ helperModels: { ...config.value.helperModels, [key]: true } });
      ctx.syncLiveSubtitles();
    },
    fasterReplies: async (change) => {
      const method = `model.faster.${change?.do ?? "status"}`;
      const params = change ? { id: change.id } : {};
      const daemon = ctx.getDaemon();
      if (daemon) return (await daemon.invokeRpc(method, params)) as FasterRepliesView;
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) return attachedClient.call<FasterRepliesView>(method, params);
      if (change) throw new Error("AstraDaemon is not running.");
      return null;
    },
    resourceGovernor: () => ctx.getDaemon()?.getResourceGovernor() ?? null,
    hydrateHardwareProfile: () =>
      ctx.getDaemon()?.waitForHardwareProfile(2_500) ?? Promise.resolve(),
    customBrainManager: () => ctx.getDaemon()?.getCustomBrainManager() ?? null,
    customBrainCall: async <M extends CustomBrainRpcMethod>(
      method: M,
      params: CustomBrainRpcMap[M]["request"],
      onProgress?: (progress: CustomBrainDownloadProgressView) => void,
    ): Promise<CustomBrainRpcMap[M]["response"]> => {
      const daemon = ctx.getDaemon();
      if (daemon) {
        return (await daemon.invokeRpc(method, params as Record<string, unknown>, {
          emitEvent: (event, payload) => {
            if (event === "models:custom:progress" && payload && typeof payload === "object") {
              onProgress?.(payload as CustomBrainDownloadProgressView);
            }
          },
        })) as CustomBrainRpcMap[M]["response"];
      }
      const attachedClient = ctx.getAttachedClient();
      if (attachedClient) {
        return attachedClient.call<CustomBrainRpcMap[M]["response"]>(
          method,
          params as Record<string, unknown>,
          (ev) => {
            if (ev.event === "models:custom:progress" && ev.params && typeof ev.params === "object") {
              onProgress?.(ev.params as CustomBrainDownloadProgressView);
            }
          },
        );
      }
      throw new Error("AstraDaemon is not running.");
    },
    onCustomBrainChanged: () => {
      ctx.sendToWindow("app:state", ctx.appState(false));
      ctx.sendCustomBrainTelemetry();
    },
    redactionConfigExtras: () => ctx.collectDesktopRedactionExtras(),
    episodicGraph: () => ctx.getDaemon()?.getEpisodicGraph() ?? null,
    dailyRituals: () => ctx.getDaemon()?.getDailyRituals() ?? null,
    stories: ctx.storiesInApp,
    openLoops: () => ctx.getDaemon()?.getOpenLoops() ?? null,
    lessons: () => ctx.getDaemon()?.getLessons() ?? null,
    practice: () => ctx.getDaemon()?.getPracticeRuns() ?? null,
    cloudProfileCard: () => ctx.getDaemon()?.getCloudProfileCard() ?? null,
    communityKeyStore: () => ctx.getDaemon()?.getCommunityKeyStore() ?? null,
    costAudit: () =>
      ctx.getDaemon()?.getSafetyHandle()?.costAudit ??
      ctx.getDaemon()?.getBrain()?.getSafetyServices().costAudit ??
      null,
    isSessionReadLocalOnly: () => ctx.getDaemon()?.getEngine()?.isSessionLocalOnly() === true,
    modelRouter: () => ctx.getDaemon()?.getModelRouter() ?? null,
    managedLlamaServer: () => ctx.getDaemon()?.getManagedLlamaServer() ?? null,
    builtInEngineHold: async () =>
      readRepairList(await ctx.readRepairListRpc().catch(() => null))?.engineHold ?? null,
    onCascadeChanged: () => {
      ctx.getDaemon()?.syncRoutingAndOfflineFromConfig();
    },
    contextPulse: () => ctx.getDaemon()?.getContextPulse() ?? null,
    guidedCoach: () => ctx.getDaemon()?.getGuidedCoach() ?? null,
    attentionArbiter: () => ctx.getDaemon()?.getAttentionArbiter() ?? null,
    reachyMini: () => ctx.getDaemon()?.getReachyMini() ?? null,
    isFullscreenGameActive: () => ctx.isFullscreenGameActive(),
    onAvatarStudioStageYield: (req) => {
      const yielded = req.yield === true;
      ctx.setAvatarStudioStageYielded(yielded);
      if (yielded) {
        ctx.sendToWindow("stage:yield-2d", { yield: true });
        ctx.syncDesktopCursorGazeTimer();
        return;
      }
      if (!ctx.isStageYieldLowPower() && !(ctx.isFullscreenGameActive() && config.value.yieldToGames)) {
        ctx.sendToWindow("stage:yield-2d", { yield: false });
        ctx.syncDesktopCursorGazeTimer();
      }
    },
    acousticClassifierStatus: () => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.getAcousticClassifierStatus();
      const attachedClient = ctx.getAttachedClient();
      if (ctx.isAttachedMode() && attachedClient) {
        return attachedClient.call("acoustic.status", {});
      }
      return {
        enabled: config.value.hearing.acousticEvents === true,
        narrowedOnly: true,
        lastEvent: null,
      };
    },
    setAcousticClassifierEnabled: async (enabled) => {
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.setAcousticClassifierEnabled(enabled);
      const attachedClient = ctx.getAttachedClient();
      if (ctx.isAttachedMode() && attachedClient) {
        return attachedClient.call("acoustic.setEnabled", { enabled });
      }
      await config.update({
        hearing: {
          ...config.value.hearing,
          acousticEvents: enabled,
        },
      });
      return {
        enabled: config.value.hearing.acousticEvents === true,
        narrowedOnly: true,
        lastEvent: null,
      };
    },
    hearing: () => ctx.hearing,
    attachedClient: () => ctx.getAttachedClient(),
    micHotplugState: () => ctx.getLatestMicHotplugState(),
    selectMicDevice: (pref) => {
      ctx.sendToWindow(NATIVE_VOICE_IPC_CHANNELS.micDevicePreference, pref);
    },
    callHushingState: () =>
      voice.callHushingState() ?? ctx.getDaemon()?.getCallHushingMonitor()?.getState() ?? null,
    expressiveTtsStatus: () => voice.expressiveTtsStatus(),
    smartTurnStatus: () => voice.smartTurnStatus(),
    configureSmartTurn: (patch) => voice.configureSmartTurn(patch),
    duplexVoiceStatus: () => {
      const daemonStatus = ctx.getDaemon()?.getDuplexVoiceStatus() ?? null;
      const voiceStatus = voice.duplexVoiceStatus();
      if (!daemonStatus) return voiceStatus;
      const useVoiceBackend =
        daemonStatus.activeTalkerBackend === "apache2-streaming-pcm-cascade" ||
        daemonStatus.activeTalkerBackend === "unavailable";
      const voiceHasTurns = voiceStatus.turnsCompleted > 0 || voiceStatus.bargeInCount > 0;
      return {
        ...daemonStatus,
        enabled: daemonStatus.enabled || voiceStatus.enabled,
        ...(useVoiceBackend
          ? {
              activeTalkerBackend: voiceStatus.activeTalkerBackend,
              activeTtsEngineName: voiceStatus.activeTtsEngineName,
              realTtsBackendAvailable: voiceStatus.realTtsBackendAvailable,
              unavailableReason: voiceStatus.unavailableReason,
            }
          : {}),
        turnsCompleted: Math.max(daemonStatus.turnsCompleted, voiceStatus.turnsCompleted),
        bargeInCount: Math.max(daemonStatus.bargeInCount, voiceStatus.bargeInCount),
        turnEosCutoffCount: Math.max(
          daemonStatus.turnEosCutoffCount,
          voiceStatus.turnEosCutoffCount,
        ),
        ambientToolEscalationsBlocked: Math.max(
          daemonStatus.ambientToolEscalationsBlocked,
          voiceStatus.ambientToolEscalationsBlocked,
        ),
        strippedControlArtifactsCount: Math.max(
          daemonStatus.strippedControlArtifactsCount,
          voiceStatus.strippedControlArtifactsCount,
        ),
        ...(voiceHasTurns
          ? {
              ttfaP50Ms: voiceStatus.ttfaP50Ms ?? daemonStatus.ttfaP50Ms,
              ttfaP95Ms: voiceStatus.ttfaP95Ms ?? daemonStatus.ttfaP95Ms,
              lastTtfaMs: voiceStatus.lastTtfaMs ?? daemonStatus.lastTtfaMs,
              bargeInP50Ms: voiceStatus.bargeInP50Ms ?? daemonStatus.bargeInP50Ms,
              bargeInP95Ms: voiceStatus.bargeInP95Ms ?? daemonStatus.bargeInP95Ms,
              lastBargeInStopMs: voiceStatus.lastBargeInStopMs ?? daemonStatus.lastBargeInStopMs,
            }
          : {}),
        updatedAtMs: Math.max(daemonStatus.updatedAtMs, voiceStatus.updatedAtMs),
      };
    },
    configureDuplexVoice: async (patch) => {
      voice.configureDuplexVoice(patch);
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.configureDuplexVoice(patch);
      return voice.duplexVoiceStatus();
    },
    probeDuplexSpeechEndpoint: async (endpointUrl) => {
      const daemon = ctx.getDaemon();
      if (daemon) {
        const probed = await daemon.probeDuplexSpeechEndpoint(endpointUrl);
        await voice.probeDuplexSpeechEndpoint(endpointUrl).catch(() => undefined);
        return probed;
      }
      return voice.probeDuplexSpeechEndpoint(endpointUrl);
    },
    resolveDuplexTask: (req) => {
      const voiceRes = voice.resolveDuplexTask(req);
      const daemon = ctx.getDaemon();
      if (daemon) return daemon.resolveDuplexTask(req);
      return voiceRes;
    },
    onnxSpanVerifierStatus: () => ctx.getDaemon()?.getOnnxSpanVerifierStatus() ?? null,
    whiteBoxProbes: () => ctx.getDaemon()?.getWhiteBoxProbes() ?? null,
    roomTwin: () => ctx.getDaemon()?.getRoomTwin() ?? null,
    gameWatch: () => ctx.getDaemon()?.getGameWatch() ?? null,
    dataDir: () => ctx.getDaemon()?.getDataDir() ?? dataDir(),
    workspaceDir: () => ctx.getDaemon()?.getEnvironment()?.workspace ?? workspaceDir(),
    memoryOs: () => ctx.getDaemon()?.getMemoryOs() ?? null,
    erasureReceiptStore: () => ctx.getDaemon()?.getErasureReceiptStore() ?? null,
    previewDaemonErasureCascade: async (params) => {
      const daemon = ctx.getDaemon();
      if (daemon) {
        return (await daemon.invokeRpc(
          "memory.erasureCascadePreview",
          params as Record<string, unknown>,
        )) as ErasureCascadePreviewResult;
      }
      const attachedClient = ctx.getAttachedClient();
      if (ctx.isAttachedMode() && attachedClient) {
        return attachedClient.call<ErasureCascadePreviewResult>(
          "memory.erasureCascadePreview",
          params as Record<string, unknown>,
        );
      }
      throw new Error("Memory OS erasure daemon is not running.");
    },
    executeDaemonErasureCascade: async (params) => {
      const daemon = ctx.getDaemon();
      if (daemon) {
        try {
          return (await daemon.invokeRpc(
            "memory.erasureCascade",
            params as Record<string, unknown>,
          )) as ErasureCascadeExecutionResult;
        } finally {
          // Attached, her daemon tells the window itself.
          if (params.matchTokens?.length) ctx.sendToWindow("chat:forgotten");
        }
      }
      const attachedClient = ctx.getAttachedClient();
      if (ctx.isAttachedMode() && attachedClient) {
        return attachedClient.call<ErasureCascadeExecutionResult>(
          "memory.erasureCascade",
          params as Record<string, unknown>,
        );
      }
      throw new Error("Memory OS erasure daemon is not running.");
    },
    listDaemonErasureReceipts: async () => {
      const daemon = ctx.getDaemon();
      if (daemon) {
        return (await daemon.invokeRpc("memory.erasureReceipts", {})) as ErasureCascadeReceipt[];
      }
      const attachedClient = ctx.getAttachedClient();
      if (ctx.isAttachedMode() && attachedClient) {
        return attachedClient.call<ErasureCascadeReceipt[]>("memory.erasureReceipts", {});
      }
      return [];
    },
    sendToWindow: ctx.sendToWindow,
    rebuildTrayMenu: () => ctx.rebuildTrayMenu(),
  };
}
