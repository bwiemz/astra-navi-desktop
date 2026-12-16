import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { describeSource } from "../core/agenda.ts";
import {
  checkBootstrapStatus,
  runBootstrapTask,
  type BootstrapTask,
} from "../core/bootstrap.ts";
import { gameOnCard as cardGameOnCard } from "../core/cardWatch.ts";
import { daysAboard } from "../core/clock.ts";
import {
  characterFreeTextDefaults,
  SETTINGS_LOCKED_NOTHING_SAVED,
  type ConfigStore,
} from "../core/config.ts";
import { MASKED_SECRET } from "../core/configSecrets.ts";
import type { HearingTimeline } from "./hearingTimeline.ts";
import { registerTailscaleMeshIpc } from "./tailscaleMeshIpc.ts";
import { type WindowsAgentPlatformController } from "../core/windowsAgentPlatform/index.ts";
import { createOffTacticalOfficerStatus, MIN_TACTICAL_GSI_TOKEN_LENGTH, toTacticalOfficerSettingsView, type TacticalOfficerStatus } from "../shared/tacticalOfficer.ts";
import { createOffWindowsAgentPlatformStatus, DEFAULT_ODR_OUTBOUND_SERVER_ID, MAX_APPROVED_ODR_CONNECTORS, toWindowsAgentPlatformSettingsView, type WindowsAgentPlatformStatus } from "../shared/windowsAgentPlatform.ts";
import {
  detectExistingCiphertextSync,
  KeyUnavailableError,
  type EncryptedStore,
  type KeyringSecretBackend,
} from "../core/encryptedStore.ts";
import type { LocalEngine } from "../core/engine.ts";
import type { EpisodicGraph } from "../core/episodic.ts";
import type { DailyRitualsManager } from "../core/dailyRituals.ts";
import type { AttentionArbiter } from "../core/attention.ts";
import type { CloudProfileCardStore } from "../core/cloudProfileCard.ts";
import type { CommunityPublisherKeyring } from "../core/communityPublisherKeys.ts";
import type { SemanticContextPulse } from "../core/contextPulse.ts";
import type { CostAuditLog } from "../core/costAudit.ts";
import type { GuidedCoach } from "../core/guidedCoach.ts";
import type { ManagedLlamaServerBackend } from "../core/llamaServerBackend.ts";
import type { ModelRouter } from "../core/modelRouter.ts";
import type { OpenLoopTracker } from "../core/openLoops.ts";
import { ProjectWatchLedger } from "../core/projectWatchLedger.ts";
import { type CallHushingState, type ExpressiveGpuTtsStatus, type MicDevicePreference, type MicHotplugState } from "../shared/nativeVoiceIpc.ts";
import { benchmarkFirstLaunchHardware } from "../core/hardwareTuner.ts";
import { describeHelperModel, HELPER_MODEL_KEYS, type HelperModelKey, type HelperModelStatus } from "../core/helperModels.ts";
import type { Initiative } from "../core/initiative.ts";
import { hasRecoveryEnvelope } from "../core/keyRecovery.ts";
import { ProfileQuiesceError } from "../core/dataDirFreeze.ts";
import { LANGUAGE_CODES, LANGUAGES, type LanguageCode } from "../core/languages.ts";
import type { ListenersRuntimeStatus } from "../core/localApiServer.ts";
import { listenerTokenWeakness, MCP_STDIO_IN_DAEMON_ERROR, validateListenerBindHost } from "../core/listenerSecurity.ts";
import { type LocalSecretBackendProbe } from "../core/secrets.ts";
import type {
  ConfirmIncomingResult,
  PairedDeviceInfo,
  PairingCodeInfo,
  PendingOutgoingPairing,
} from "../core/sync/syncPairing.ts";
import { BRAIN_MODELS, MOE_WORKSTATION_MODELS } from "../core/models.ts";
import { type MemoryStore } from "../core/memory.ts";
import type { DreamingReport, MemoryDreamer } from "../core/memoryDreamer.ts";
import { type MigrationImportReport, type MigrationSourceKind } from "../core/migrationImport.ts";
import { type SkillIndexEntry } from "../core/skillMdLoader.ts";
import { CONNECTOR_KINDS, CONNECTOR_SCOPE_PROMPTS, connectorConfigKey, type MemoryConnectorManager } from "../core/memoryConnectors/index.ts";
import type { McpHub } from "../core/mcpClient.ts";
import type { MissionBoard } from "../core/missionPlan.ts";
import type { NoticeWatch } from "../core/notices.ts";
import type { OfflineState } from "../core/offlineCoordinator.ts";
import { dataDir, modelsDir, ordersFile, resolveBundledRoot, stationDir } from "../core/paths.ts";
import { classifyInferenceEndpoint, describeInferenceLocality } from "../core/openaiBackend.ts";
import { sanitizePersonaText } from "../core/personaCard.ts";
import {
  validateLoopbackVisionUrl,
  type LlamaVisionSidecar,
} from "../core/visionSidecar.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  inspectProfileBackup,
  ProfileRestoreRollbackError,
} from "../core/profileBackup.ts";
import type { Reach } from "../core/reach.ts";
import type { Recall } from "../core/recall.ts";
import { auditSecurityRules } from "../core/ruleAudit.ts";
import type { SearchBudget } from "../core/searchBudget.ts";
import type { SelfCheckResult } from "../core/selfCheck.ts";
import { excerpt, type StandingOrder } from "../core/standingOrders.ts";
import { StationAccount } from "../core/stationAccount.ts";
import type { CustomBrainModelManager } from "../core/customBrainModel.ts";
import type { ResourceGovernor } from "../core/resourceGovernor.ts";
import type { ConfigRedactionSource } from "../core/supportBundle.ts";
import { CUSTOM_BRAIN_IPC_CHANNELS, CUSTOM_BRAIN_RPC_METHODS, type CustomBrainDownloadProgressView, type CustomBrainRpcMap, type CustomBrainRpcMethod, type HardwareRecommendProfileResponse } from "../shared/customBrainIpc.ts";
import { forShow, type ShownTrace, type TraceKeeper } from "../core/trace.ts";
import { hardwareProfileFile } from "../core/transientDirs.ts";
import {
  DEFAULT_SIGNED_MANIFEST_URL,
  DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM,
  UpdateFloorStore,
} from "../core/signedRuntimeManifest.ts";
import { checkSignedRuntimeUpdate, type UpdateCheckResult } from "../core/updateCheck.ts";
import { attachNavigationGuards, buildHardenedWebPreferences } from "./windowSecurity.ts";
import { wakeAliasWarnings } from "../core/wakeName.ts";
import { windowsSystemProgram } from "../core/windowsPrograms.ts";
import type { ConversationArchive } from "../core/archive.ts";
import { detectDistributionChannel, shouldCheckGithubUpdates } from "../shared/distribution.ts";
import type { BootstrapStatusView, ConnectorStatusView, DreamingStatusView, EncryptionRecoveryStatusView, HardwareRecommendationView, ModelDownloadStatusView, PolicyAuditSummaryView, ProfileBackupActionResult, ProfileRestoreActionResult, SettingsPatch, SettingsView, SupportBundleResultView, SyncRunResultView, SyncSettingsSummaryView } from "../shared/settings.ts";
import { isLoopbackProbeUrl } from "../core/llamaHiddenStateProbe.ts";
import type {
  LiveSubtitlesStatus,
  PerchStatus,
  StageEmbodimentConfig,
  StageNeuralAnimationTelemetry,
  WebcamPresenceStatus,
} from "../shared/ipc.ts";
import {
  DEFAULT_LIVE_SUBTITLES_OFF_DETAIL,
  DEFAULT_LIVE_SUBTITLES_STATUS,
} from "../shared/liveSubtitles.ts";
import type { AcousticClassifierStatusView } from "../shared/phase3SettingsIpc.ts";
import { DEFAULT_PERCH_OFF_DETAIL } from "../shared/windowPerching.ts";
import { setStartAtLogin } from "./loginStart.ts";
import { buildMcpServerViews } from "./mcpIpc.ts";
import {
  ProfileBackupPassphraseSchema,
  SettingsPatchSchema,
} from "./settingsSchema.ts";
import { exportSupportBundle } from "./settingsHandlers/supportBundleIpc.ts";
import { registerCloudCascadeIpc, resolveProbeApiKey } from "./settingsHandlers/cloudCascadeIpc.ts";
import { registerCompanionSoulIpc } from "./settingsHandlers/companionSoulIpc.ts";
import {
  registerConnectorsSyncIpc,
  type ConnectorsSyncIpcHandle,
} from "./settingsHandlers/connectorsSyncIpc.ts";
import { registerDreamingIpc } from "./settingsHandlers/dreamingIpc.ts";
import { registerEvolutionSettingsIpc } from "./settingsHandlers/evolutionSettingsIpc.ts";
import { registerMissionRecoveryIpc } from "./settingsHandlers/missionRecoveryIpc.ts";
import { registerSecurityGrantsIpc } from "./settingsHandlers/securityGrantsIpc.ts";
import { registerStoriesSettingsIpc, type StoriesAccess } from "./settingsHandlers/storiesIpc.ts";
import { registerVocabularyIpc } from "./settingsHandlers/vocabularyIpc.ts";
import {
  applyExpressiveGpuTtsPatch,
  buildExpressiveGpuTtsSettingsView,
  registerVoiceHardwareIpc,
} from "./settingsHandlers/voiceHardwareIpc.ts";
import {
  registerAvatarStudioIpc,
  StageContextYieldController,
} from "./settingsHandlers/avatarStudioIpc.ts";
import {
  attachNativeSurfaceController,
  type NativeSurfaceController,
} from "./nativeSurfaces.ts";

export { resolveProbeApiKey };

/**
 * The settings window, its view of how things stand, applying patches from it, and all
 * `settings:*` IPC handlers. Kept isolated from her own window so nothing written by a
 * language model can reach settings or station accounts.
 */

const runFile = promisify(execFile);

export interface SettingsIpcDeps {
  appOrigin: string;
  config: ConfigStore;
  engine(): LocalEngine | null;
  memoryStore(): MemoryStore | null;
  archive(): ConversationArchive | null;
  traces: TraceKeeper;
  noticeWatch(): NoticeWatch | null;
  initiative(): Initiative | null;
  reach(): Reach | null;
  recall?(): Recall | null;
  /** The user's yes to fetching the recall model; starts the download. */
  allowRecallModel?(): Promise<void>;
  /**
   * Where each helper model stands, as the daemon knows it (downloads running or failed), or
   * undefined while there is no daemon to ask.
   */
  helperModels?(): HelperModelStatus[] | undefined;
  /** The user's yes to fetching one helper model; saves it and starts the download. */
  allowHelperModel?(key: HelperModelKey): Promise<void>;
  mcpHub?(): McpHub | null;
  visionSidecar?(): LlamaVisionSidecar | null;
  board?(): MissionBoard | null;
  searchBudget(): SearchBudget | null;
  designedVoices(): string[];
  /** Her saying a word as a WAV data address (Listen). Absent in tests that never hear it. */
  sayWord?(shown: string, voiceText: string, heardAs: readonly string[]): Promise<string | null>;
  fullVoiceReady(): boolean;
  createVoice(): Promise<void>;
  chooseBrain(choice: string): void;
  chooseLean(lean: boolean): void;
  chooseLanguage(language: LanguageCode): void;
  chooseVoice(engine: "full" | "light", design: string): void;
  setHandsOff(off: boolean): Promise<void>;
  forgetConversations(): Promise<void>;
  showLearned(): Promise<void>;
  showActions(): Promise<void>;
  showSelfCheck(): Promise<void>;
  runSelfCheck?(): Promise<SelfCheckResult>;
  desktopSessionNotice?(): string | null;
  recentErrors?(): readonly string[];
  safeModeStatus?(): { active: boolean; consecutiveCrashes: number; reason: string | null };
  clearSafeMode?(): Promise<void>;
  /** Optional override for Settings "Check for Updates" (defaults to Ed25519 SignedRuntimeManifest verification). */
  checkSignedUpdates?(): Promise<UpdateCheckResult>;
  applyHotkeys?(): { failed: string[] };
  applyStageOptions?(): void;
  getStageEmbodimentConfig?(): StageEmbodimentConfig;
  getNeuralAnimationStatus?(): StageNeuralAnimationTelemetry;
  beforeProfileRestore?(): Promise<void>;
  relaunchAfterRestore?(): void;
  encryptedStore?(): EncryptedStore | null;
  encryptionLockState?(): {
    locked: boolean;
    reason: string | null;
    message: string | null;
    existingCiphertextFiles: string[];
    dataDir: string;
  } | null;
  retryUnlockEncryption?(): Promise<{ ok: true } | { ok: false; error: string }>;
  recoverEncryptionAccess?(input: {
    recoveryKey?: string;
    recoveryPassphrase?: string;
    newPassphrase?: string;
  }): Promise<
    | {
        ok: true;
        method: "recovery-key" | "recovery-envelope" | "passphrase";
        reboundToKeyring: boolean;
        passphraseSet?: boolean;
        setAside?: { name: string; why: string }[];
      }
    | { ok: false; error: string }
  >;
  quarantineLockedData?(confirmText: string): Promise<
    | { ok: true; quarantineDir: string | null; movedFiles: string[] }
    | { ok: false; error: string }
  >;
  recoveryTargetKeyring?(): {
    keyring?: KeyringSecretBackend;
    secretBackend?: LocalSecretBackendProbe;
  } | null;
  showAvatarWindow?(): void;
  importModel?(): Promise<void>;
  webcamPresenceStatus?(): WebcamPresenceStatus;
  windowPerchingStatus?(): PerchStatus;
  liveSubtitlesStatus?(): LiveSubtitlesStatus;
  onLiveSubtitlesChanged?(): void;
  tacticalOfficerStatus?(): TacticalOfficerStatus;
  onTacticalOfficerChanged?(): Promise<void> | void;
  windowsAgentPlatform?(): WindowsAgentPlatformController | null;
  windowsAgentPlatformStatus?(): WindowsAgentPlatformStatus;
  onWindowsAgentPlatformChanged?(): Promise<void> | void;
  loadCharacterBundle?(bundlePath: string): Promise<{ name: string }>;
  onCharacterChanged?(): void;
  /** Lightweight instruction refresh after memory edits (must NOT interrupt or unload VRAM). */
  onMemoryChanged?(): void;
  onCharacterReset?(): Promise<void>;
  onInferenceChanged?(): Promise<void>;
  onListenersChanged?(): Promise<void>;
  listenersStatus?(): ListenersRuntimeStatus;
  connectorManager?(): MemoryConnectorManager | null;
  onConnectorsChanged?(): Promise<void>;
  dreamingStatus?(): DreamingStatusView;
  memoryDreamer?(): MemoryDreamer | null;
  onDreamingChanged?(): void;
  runDreamingNow?(): Promise<DreamingReport>;
  offlineState?(): OfflineState | null;
  onOfflineChanged?(): void;
  onAmbientPresenceChanged?(): Promise<void> | void;
  /** Self-repair's switch or tries changed: an attached daemon is told (`forwardSelfRepair`). */
  onSelfRepairChanged?(): Promise<void> | void;
  checkConnectivity?(): Promise<OfflineState | null>;
  replayOfflineOutbox?(): Promise<{
    replayed: number;
    failed: number;
    remaining: number;
    skippedOffline: boolean;
  }>;
  syncStatus?(): SyncSettingsSummaryView;
  syncPairBegin?(): Promise<PairingCodeInfo>;
  syncPairCancel?(): boolean;
  syncPairConfirmIncoming?(nodeId: string): Promise<ConfirmIncomingResult>;
  syncPairRejectIncoming?(nodeId?: string): boolean;
  syncPairJoinStart?(input: {
    endpoint: string;
    code: string;
    label?: string;
  }): Promise<PendingOutgoingPairing>;
  syncPairJoinConfirm?(ticket: string): Promise<PairedDeviceInfo>;
  syncPairJoinCancel?(ticket?: string): boolean;
  syncRunNow?(): Promise<SyncRunResultView>;
  syncUnpairPeer?(peerId: string): Promise<{ ok: boolean; peerId: string }>;
  revokeDeviceEverywhere?(
    deviceId: string,
    opts?: { reason?: string },
  ): Promise<{
    ok: boolean;
    deviceId: string;
    existed?: boolean;
    droppedSseStreams?: number;
    droppedVoiceStreams?: number;
    elapsedMs?: number;
    gossipQueued?: boolean;
  }>;
  listSkills?(): Promise<SkillIndexEntry[]>;
  previewMigration?(input: {
    from: MigrationSourceKind;
    sourceDir?: string;
  }): Promise<MigrationImportReport>;
  applyMigration?(input: {
    from: MigrationSourceKind;
    sourceDir?: string;
    applySoul?: boolean;
    applyMemories?: boolean;
    applyMcpServers?: boolean;
  }): Promise<
    MigrationImportReport & {
      appliedSoul: false;
      soulHeldForReview: boolean;
      appliedMemories: number;
      appliedMcpServers: number;
    }
  >;
  /** Optional fetch override used by `settings:test-inference` (for deterministic testing). */
  probeFetch?: typeof fetch;
  detectGameOnCard?(): Promise<string | null>;
  resourceGovernor?(): ResourceGovernor | null;
  hydrateHardwareProfile?(): Promise<void>;
  customBrainManager?(): CustomBrainModelManager | null;
  customBrainCall?<M extends CustomBrainRpcMethod>(
    method: M,
    params: CustomBrainRpcMap[M]["request"],
    onProgress?: (progress: CustomBrainDownloadProgressView) => void,
  ): Promise<CustomBrainRpcMap[M]["response"]>;
  onCustomBrainChanged?(): void;
  redactionConfigExtras?(): Pick<
    ConfigRedactionSource,
    "ideBridge" | "wasmPlugins" | "station" | "publisherKeys"
  >;
  episodicGraph?(): EpisodicGraph | null;
  dailyRituals?(): DailyRitualsManager | null;
  stories?: StoriesAccess;
  openLoops?(): OpenLoopTracker | null;
  projectWatchLedger?(): ProjectWatchLedger | null;
  cloudProfileCard?(): CloudProfileCardStore | null;
  communityKeyStore?(): CommunityPublisherKeyring | null;
  costAudit?(): CostAuditLog | null;
  isSessionReadLocalOnly?(): boolean;
  modelRouter?(): ModelRouter | null;
  managedLlamaServer?(): ManagedLlamaServerBackend | null;
  /** G23: since when her built-in engine stands in for her brain's server; null when it does not. */
  builtInEngineHold?(): Promise<{ since: number } | null>;
  onCascadeChanged?(): Promise<void> | void;
  contextPulse?(): SemanticContextPulse | null;
  guidedCoach?(): GuidedCoach | null;
  attentionArbiter?(): AttentionArbiter | null;
  isFullscreenGameActive?(): boolean;
  acousticClassifierStatus?(): Promise<AcousticClassifierStatusView> | AcousticClassifierStatusView;
  setAcousticClassifierEnabled?(enabled: boolean): Promise<AcousticClassifierStatusView>;
  /** Phase 6 (`EM-9`): yields/restores main Stage 3D WebGL/WebGPU context for Avatar Studio. */
  onAvatarStudioStageYield?(req: { yield: boolean; reason: string }): void;
  latestTtfaMs?(): number | null;
  hearing?(): Pick<HearingTimeline, "latest" | "recent" | "latestTypedAt"> | null;
  latestAecErleDb?(): number | null;
  approveMissionRecovery?(
    missionId: string,
    proposalId: string,
  ): Promise<{ ok: boolean; reason?: string }>;
  rejectMissionRecovery?(missionId: string, proposalId: string): Promise<boolean>;
  attachedClient?(): {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
  micHotplugState?(): MicHotplugState | null;
  selectMicDevice?(pref: Partial<MicDevicePreference>): Promise<void> | void;
  callHushingState?(): CallHushingState | null;
  expressiveTtsStatus?(): ExpressiveGpuTtsStatus | null;
  dataDir?(): string;
  workspaceDir?(): string;
  sendToWindow(channel: string, payload?: unknown): void;
  rebuildTrayMenu(): void;
}

/**
 * Resolves the persisted API key when saving inference settings: if the server URL
 * changes to a different origin (or is cleared) without an explicit new API key in the
 * same save, clears the old provider's saved key so real chat traffic never sends it
 * to the new host.
 */
export function resolveSavedInferenceApiKey(
  prevBaseUrl: string,
  prevApiKey: string,
  nextBaseUrl: string,
  patchApiKey: string | undefined,
): string {
  if (patchApiKey !== undefined) return patchApiKey.trim();
  const prevTrimmed = prevBaseUrl.trim();
  const nextTrimmed = nextBaseUrl.trim();
  if (!nextTrimmed) return "";
  if (!prevTrimmed) return prevApiKey;
  try {
    const prevOrigin = new URL(prevTrimmed).origin;
    const nextOrigin = new URL(nextTrimmed).origin;
    return prevOrigin === nextOrigin ? prevApiKey : "";
  } catch {
    return prevTrimmed === nextTrimmed ? prevApiKey : "";
  }
}

export interface SettingsController {
  settingsWindow(): BrowserWindow | null;
  fromSettingsWindow(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean;
  settingsView(): SettingsView;
  openSettings(): void;
  registerSettingsIpc(): void;
  exportSupportBundle(): Promise<SupportBundleResultView>;
  stationUsername(): string | null;
  sendDownloadProgress(status: ModelDownloadStatusView): void;
  sendCustomBrainDownloadProgress(progress: CustomBrainDownloadProgressView): void;
  sendWebcamStatus(status: WebcamPresenceStatus): void;
  sendNeuralAnimationStatus(status?: StageNeuralAnimationTelemetry): void;
  sendPerchStatus(status: PerchStatus): void;
  sendSubtitlesStatus(status: LiveSubtitlesStatus): void;
  sendTacticalStatus(status?: TacticalOfficerStatus): void;
  sendWindowsAgentStatus(status?: WindowsAgentPlatformStatus): void;
  sendSyncStatus(status?: SyncSettingsSummaryView): void;
  setWatching(on: boolean): Promise<void>;
  setHearingPc(on: boolean): Promise<void>;
  setStationOpen(on: boolean): Promise<void>;
  rereadStationAccount(): Promise<void>;
  noteResetAsked(device: { name: string; pairedAt: string }): string;
  describeBraveUse(): string;
  detectFirewall(): Promise<void>;
  startAtLogin(): boolean;
  noteStartAtLogin(on: boolean): void;
  setHandsAbilities(abilities: SettingsView["hands"]): void;
  setPhoneLink(on: boolean): void;
  setCanAskPassword(can: boolean): void;
  setGameModeYield(active: boolean): void;
  notifyHandsOff(active: boolean): void;
  notifyVaultLocked(locked: boolean): void;
}

/**
 * Attached to a background daemon, her repairs run there and read its own settings, so this
 * app's saved self-repair settings are sent to it (I3). Embedded, they are one store already.
 */
export async function forwardSelfRepair(
  attached: { call(method: string, params?: Record<string, unknown>): Promise<unknown> } | null,
  config: Pick<ConfigStore, "value">,
): Promise<void> {
  if (attached === null) return;
  await attached.call("config.patch", { patch: { selfRepair: { ...config.value.selfRepair } } });
}

export function createSettingsController(deps: SettingsIpcDeps): SettingsController {
  const { config } = deps;
  const gameOnCard = (): Promise<string | null> =>
    deps.detectGameOnCard ? deps.detectGameOnCard() : cardGameOnCard();
  let connectorsSyncHandle: ConnectorsSyncIpcHandle | null = null;
  let settingsWindow: BrowserWindow | null = null;
  let settingsSurfaceController: NativeSurfaceController | null = null;
  let settingsGameModeYield = false;
  const avatarStudioStageYield = new StageContextYieldController({
    onYield: ({ reason }) => deps.onAvatarStudioStageYield?.({ yield: true, reason }),
    onRestore: ({ reason }) => deps.onAvatarStudioStageYield?.({ yield: false, reason }),
  });
  let startAtLogin = false;
  let handsAbilities: SettingsView["hands"] = null;
  let phoneLink = false;
  let canAskPassword = false;
  /** A firewall found running on this PC when the app started, by its service name. */
  let firewall: string | null = null;
  /**
   * The name and password for the station, read from its folder: what is shown and set
   * while the station is switched off and there is no station to ask.
   */
  let stationAccountAtRest: StationAccount | null = null;
  /** The store that account was read with: a new one (after unlocking) means reading afresh. */
  let stationAccountStore: EncryptedStore | null = null;
  /** A paired device asked for the sign-in password to be reset, and the user has not answered yet. */
  let resetAsked: { device: string; at: string } | null = null;
  let lastBootstrapStatus: BootstrapStatusView | undefined;
  let cachedAttachedVramRec: HardwareRecommendProfileResponse | null = null;

  /** The account as it stands now: the open station's own, or the one read from its folder. */
  function stationAccount(): StationAccount | null {
    return deps.reach()?.station?.account ?? stationAccountAtRest;
  }

  /** Reads the account from disk again, after something may have changed it. */
  async function rereadStationAccount(): Promise<void> {
    // The account is sealed with the rest of her. Without her key (her data is locked) there
    // is none to show, and none is set: it is never written readable instead.
    const enc = deps.encryptedStore?.() ?? null;
    if (!enc) {
      stationAccountAtRest = null;
      stationAccountStore = null;
      return;
    }
    if (!stationAccountAtRest || stationAccountStore !== enc) {
      stationAccountAtRest = new StationAccount({ dir: stationDir(), encryptedStore: enc });
      stationAccountStore = enc;
    }
    await stationAccountAtRest.load().catch(() => undefined);
  }

  function noteResetAsked(device: { name: string; pairedAt: string }): string {
    // A device names itself: one line, no quote marks of its own, and not long.
    const name =
      excerpt(device.name)
        .replace(/\s+/g, " ")
        .replace(/["\u201c\u201d]/g, "'")
        .slice(0, 40) || "A paired device";
    // Two devices may carry the same name: when it was paired tells them apart in
    // the list in Settings, where the one to remove is chosen.
    const paired = new Date(device.pairedAt);
    const since = Number.isNaN(paired.getTime())
      ? ""
      : `, paired ${paired.toLocaleDateString(undefined, { day: "numeric", month: "long" })}`;
    resetAsked = { device: `${name}${since}`, at: new Date().toISOString() };
    return `"${name}"${since ? ` (${since.slice(2)})` : ""} asked for the sign-in password for your devices to be reset. Nothing has been changed. If that was you, set a new one in Settings under Your other devices. If it was not, remove that device there.`;
  }

  function describeBraveUse(): string {
    const { used, limit } = deps.searchBudget()?.status() ?? { used: 0, limit: 0 };
    if (limit === 0) return `Brave Search, ${used} searches this month`;
    return used >= limit
      ? `Brave Search, but this month's ${limit} searches are used up, so she is on open sources until next month`
      : `Brave Search, ${used} of ${limit} searches used this month`;
  }

  /**
   * Finds out whether a firewall service is running. Asks the service manager; changes nothing.
   * On Windows that is Windows' own netsh, by full path (see windowsPrograms.ts); when it cannot
   * be named or asked, the firewall is taken to be on, so the hint about it is shown.
   */
  async function detectFirewall(): Promise<void> {
    if (process.platform === "win32") {
      try {
        const { stdout } = await runFile(
          windowsSystemProgram("netsh.exe", process.env),
          ["advfirewall", "show", "privateprofile", "state"],
          { timeout: 4000 },
        );
        firewall = /\bON\b/i.test(stdout) ? "windows-defender" : null;
      } catch {
        firewall = "windows-defender";
      }
      return;
    }
    for (const name of ["ufw", "firewalld"]) {
      try {
        const { stdout } = await runFile("systemctl", ["is-active", name], { timeout: 4000 });
        if (stdout.trim() === "active") {
          firewall = name;
          return;
        }
      } catch {
        // "inactive" and "not installed" both end up here
      }
    }
    firewall = null;
  }

  function encryptionStatusNow(): EncryptionRecoveryStatusView {
    const lockState = deps.encryptionLockState?.() ?? null;
    if (lockState?.locked) {
      const targetDir = lockState.dataDir || dataDir();
      return {
        locked: true,
        available: false,
        mode: "unavailable",
        reason: lockState.reason,
        ciphertextDetected: lockState.existingCiphertextFiles.length > 0,
        existingCiphertextFiles: [...lockState.existingCiphertextFiles],
        recoveryEnvelopeConfigured: hasRecoveryEnvelope(targetDir),
        canRevealRecoveryKey: false,
        canSetRecoveryPassphrase: false,
        message: lockState.message,
      };
    }
    const enc = deps.encryptedStore?.() ?? null;
    if (enc) {
      const st = enc.getKeyStatus();
      const canExportRecovery = st.available && (st.mode === "os-keyring" || st.mode === "raw-key");
      return {
        locked: !st.available,
        available: st.available,
        mode: st.mode,
        reason: st.reason,
        ciphertextDetected: st.ciphertextDetected,
        existingCiphertextFiles: [...st.existingCiphertextFiles],
        recoveryEnvelopeConfigured: hasRecoveryEnvelope(enc.dataDir),
        // A new recovery key can be made in every mode once the data key is unlocked.
        canRevealRecoveryKey: st.available,
        canSetRecoveryPassphrase: canExportRecovery,
        message: st.message,
        recoveryKeyPending: st.available && enc.isRecoveryKeyPending(),
      };
    }
    const dir = dataDir();
    const existing = detectExistingCiphertextSync(dir);
    return {
      locked: false,
      available: false,
      mode: "unavailable",
      reason: null,
      ciphertextDetected: existing.length > 0,
      existingCiphertextFiles: existing,
      recoveryEnvelopeConfigured: hasRecoveryEnvelope(dir),
      canRevealRecoveryKey: false,
      canSetRecoveryPassphrase: false,
      message: null,
    };
  }

  function connectorsViewNow(): ConnectorStatusView[] {
    const mgr = deps.connectorManager?.() ?? null;
    if (mgr) return mgr.listConnectors();
    const cfg = config.value.connectors;
    return CONNECTOR_KINDS.map((kind) => {
      const prompt = CONNECTOR_SCOPE_PROMPTS[kind];
      const key = connectorConfigKey(kind);
      const entry = cfg[key];
      const scopeConfirmed = entry.scopeConfirmed === true;
      return {
        kind,
        configKey: key,
        title: prompt.title,
        enabled: entry.enabled === true && scopeConfirmed,
        scopeConfirmed,
        scopeConfirmedAt: scopeConfirmed ? entry.scopeConfirmedAt : null,
        sources: [...entry.sources],
        ...(kind === "files"
          ? { approvedRoots: [...cfg.files.approvedRoots] }
          : {}),
        ramOnly: prompt.ramOnly,
        scopePrompt: prompt,
      };
    });
  }

  /**
   * Where each helper model stands. The daemon knows of downloads running or failed; without
   * it, what the settings file and the models folder say. Reading this fetches nothing.
   */
  function helperModelViews(): HelperModelStatus[] {
    const known = deps.helperModels?.();
    if (known) return known;
    const dirs = {
      hub: join(modelsDir(), "speech"),
      pythonVoice: join(modelsDir(), "voice-hf"),
    };
    return HELPER_MODEL_KEYS.map((key) =>
      describeHelperModel(key, config.value.helperModels[key] === true, dirs),
    );
  }

  function settingsView(): SettingsView {
    const { voice } = config.value;
    const reach = deps.reach();
    const designedVoices = deps.designedVoices();
    const fullVoiceReady = deps.fullVoiceReady();
    return {
      brain: config.value.brain,
      brains: [
        BRAIN_MODELS.small,
        BRAIN_MODELS.standard,
        BRAIN_MODELS.large,
        { ...MOE_WORKSTATION_MODELS.largeMoe, id: "qwen3.5-35b-a3b-moe" },
        BRAIN_MODELS.xl,
      ].map((model) => ({
        id: model.id,
        label: `${model.label}, about ${model.vramGb} GB of graphics memory`,
      })),
      language: config.value.language,
      languages: LANGUAGE_CODES.map((code) => ({ code, label: LANGUAGES[code].label })),
      voiceEngine: voice.engine === "light" || !fullVoiceReady ? "light" : "full",
      voiceDesign: voice.design,
      voices: designedVoices,
      designedVoicesReady: fullVoiceReady,
      expressiveGpuTts: buildExpressiveGpuTtsSettingsView(voice.expressiveGpuTts),
      speed: voice.speed,
      speak: voice.speak,
      alwaysListening: voice.alwaysListening,
      needsName: voice.needsName,
      otherNames: voice.otherNames,
      vocabulary: [...voice.vocabulary],
      lookWithoutAsking: config.value.sight.withoutAsking,
      handsOff: config.value.handsOff,
      keepConversations: config.value.keepConversations,
      pastExchanges: deps.archive()?.count ?? 0,
      notes: deps.memoryStore()?.all().length ?? 0,
      doNotDisturb: config.value.doNotDisturb,
      morningBriefing: config.value.morningBriefing,
      startAtLogin,
      idleUnloadMinutes: config.value.idleUnloadMinutes,
      thinkingTokens: config.value.thinkingTokens,
      yieldToGames: config.value.yieldToGames,
      quietInGames: config.value.quietInGames,
      leanMemory: config.value.leanMemory,
      fittingTools: config.value.fittingTools,
      keepTraces: config.value.keepTraces,
      searxngUrl: config.value.search.searxngUrl ?? "",
      // The key itself is never sent to a page.
      hasBraveKey: Boolean(config.value.search.braveApiKey),
      braveUsed: deps.searchBudget()?.status().used ?? 0,
      braveMonthlyLimit: config.value.search.braveMonthlyLimit,
      daysTogether: daysAboard(config.value.firstMetAt, new Date()),
      watch: config.value.sight.watch,
      watchSkip: config.value.sight.watchSkip,
      hearPc: config.value.hearing.pcAudio,
      readNotices: config.value.notices.read,
      noticesSkip: config.value.notices.skip,
      // Where a feed is, is never sent to a page: its address is what keeps it private.
      calendars: config.value.agenda.calendars.map(({ name, source }) => ({
        name,
        where: describeSource(source),
      })),
      headsUpMinutes: config.value.agenda.headsUpMinutes,
      workInPrograms: config.value.hands.inPrograms,
      hands: handsAbilities,
      station: (() => {
        const board = deps.board?.() ?? null;
        const pinned = board?.pinned() ?? null;
        const openMissions = (board?.list() ?? [])
          .filter((mission) => mission.state !== "cancelled")
          .map((mission) => ({
            id: mission.id,
            title: mission.title,
            state: mission.state,
            pinned: mission.pinnedToDevices === true,
          }));
        return {
          on: config.value.devices.station,
          port: config.value.devices.stationPort,
          addresses: reach?.station?.addresses() ?? [],
          fingerprint: reach?.station?.fingerprint() ?? null,
          firewall,
          platform: process.platform,
          devices: (reach?.station?.devices() ?? []).map(({ id, name, pairedAt, lastSeenAt }) => ({
            id,
            name,
            pairedAt,
            lastSeenAt,
          })),
          pinnedMission: pinned
            ? {
                id: pinned.id,
                title: pinned.title,
                state: pinned.state,
                done: pinned.steps.filter((s) => s.state === "done").length,
                total: pinned.steps.length,
              }
            : null,
          openMissions,
        };
      })(),
      // Whether a name and password are set, and the name. Nothing made from the password.
      stationAccount: {
        set: stationAccount()?.exists ?? false,
        username: stationAccount()?.username ?? null,
        changedAt: stationAccount()?.changedAt ?? null,
        resetAsked,
      },
      phoneLink,
      pingPhone: config.value.devices.pingPhone,
      machines: config.value.fleet.machines.map((machine) => ({ ...machine })),
      mcpServers: buildMcpServerViews(config.value.mcp.servers, deps.mcpHub?.() ?? null),
      semanticRoutingStatus: deps.recall?.()?.embedder?.status?.() ?? "unavailable",
      recallModelDownloadAllowed: config.value.helperModels.recall,
      recallModelFailure: deps.recall?.()?.embedder?.lastFailure?.() ?? null,
      helperModels: helperModelViews(),
      wakeAliasWarnings: wakeAliasWarnings(
        config.value.voice.otherNames,
        config.value.character.displayName,
      ),
      character: {
        userAddress: config.value.character.userAddress,
        displayName: config.value.character.displayName,
        greetingStyle: config.value.character.greetingStyle,
        traits: [...config.value.character.traits],
        speakInThirdPerson: config.value.character.speakInThirdPerson,
        bio: config.value.character.bio,
        source: config.value.character.source,
        sourceName: config.value.character.sourceName,
        untrusted: config.value.character.untrusted === true,
        characterBundle: config.value.characterBundle,
        importedPersona: config.value.importedPersona
          ? {
              from: config.value.importedPersona.from,
              importedAt: config.value.importedPersona.importedAt,
              displayName: config.value.importedPersona.displayName,
              ...(config.value.importedPersona.userAddress !== undefined
                ? { userAddress: config.value.importedPersona.userAddress }
                : {}),
              greetingStyle: config.value.importedPersona.greetingStyle,
              traits: [...config.value.importedPersona.traits],
              speakInThirdPerson: config.value.importedPersona.speakInThirdPerson,
              bio: config.value.importedPersona.bio,
            }
          : null,
      },
      vision: (() => {
        const st = deps.visionSidecar?.()?.status();
        const ready = Boolean(st?.modelReady && st?.mmprojReady);
        return {
          nativeVision: config.value.sight.nativeVision,
          llamaServerPath: config.value.sight.llamaServerPath,
          visionEndpoint: config.value.sight.visionEndpoint,
          available: st?.available ?? false,
          mode: st?.mode ?? "unavailable",
          mmprojReady: ready,
          mmprojFileName:
            st?.modelSource === "dedicated"
              ? st.modelLabel
              : (st?.mmprojDownload?.fileName ?? null),
          mmprojSizeBytes: st?.downloadTotalBytes ?? st?.mmprojDownload?.sizeBytes ?? null,
          upgradeAvailable: st?.upgradeAvailable ?? false,
          upgradeLabel: st?.upgradeLabel ?? null,
          upgradeBytes: st?.upgradeBytes ?? null,
          binaryFound: st?.binaryPath !== null && st?.binaryPath !== undefined,
          reason: st?.reason ?? "Local vision sidecar status unavailable.",
        };
      })(),
      inference: (() => {
        const inf = config.value.inference;
        const loc = describeInferenceLocality(inf);
        return {
          provider: inf.provider,
          preset: inf.preset,
          localEngine: inf.localEngine ?? "auto",
          baseUrl: inf.baseUrl,
          model: inf.model,
          hasApiKey: inf.apiKey.trim().length > 0,
          scope: loc.scope,
          host: loc.host,
          leavesMachine: loc.leavesMachine,
          label: loc.label,
        };
      })(),
      voiceStreamingCascade: config.value.voice.streamingCascade === true,
      voiceOmniAudioEar: config.value.voice.omniAudioEar === true,
      voiceTalkerReasoner: config.value.voice.talkerReasoner === true,
      stageOculesicsGaze: config.value.stage.oculesicsGaze !== false,
      stageNeuralFaceGesture: config.value.stage.neuralFaceGesture === true,
      stageAudio2FaceEndpoint: config.value.stage.audio2faceEndpoint,
      stageGestureLsmEndpoint: config.value.stage.gestureLsmEndpoint,
      ...(deps.getNeuralAnimationStatus ? { stageNeuralAnimationStatus: deps.getNeuralAnimationStatus() } : {}),
      strictVerifiedMode: {
        enabled: config.value.strictVerifiedMode.enabled === true,
        conformalAlpha: config.value.strictVerifiedMode.conformalAlpha,
        enableHiddenStateProbe: config.value.strictVerifiedMode.enableHiddenStateProbe === true,
        calibrationPath: config.value.strictVerifiedMode.calibrationPath,
        hiddenStateProbeUrl: config.value.strictVerifiedMode.hiddenStateProbeUrl,
      },
      sdft: {
        enabled: config.value.sdft.enabled === true,
        minSamples: config.value.sdft.minSamples,
        minIdleMinutes: config.value.sdft.minIdleMinutes,
        maxGpuTempC: config.value.sdft.maxGpuTempC,
      },
      canAskPassword,
      onboardingComplete: config.value.onboardingComplete,
      advancedSettings: config.value.advancedSettings,
      windowMode: config.value.windowMode,
      lowPowerStage: config.value.lowPowerStage,
      stageFullFrameRate: config.value.stageFullFrameRate,
      webcamPresence: config.value.webcamPresence,
      hologramMode: config.value.hologramMode,
      windowPerching: config.value.windowPerching,
      goWhereSheWorks: config.value.goWhereSheWorks,
      windowPerchingStatus:
        deps.windowPerchingStatus?.() ??
        (config.value.windowPerching
          ? {
              enabled: true,
              state: "idle",
              backend: "electron-bounds",
              pauseReason: null,
              anchor: "parked",
              detail: "Starting Window Perching — waiting for an active desktop window…",
            }
          : {
              enabled: false,
              state: "off",
              backend: "electron-bounds",
              pauseReason: null,
              anchor: "parked",
              detail: DEFAULT_PERCH_OFF_DETAIL,
            }),
      liveSubtitles: { ...config.value.liveSubtitles },
      selfRepair: { ...config.value.selfRepair },
      liveSubtitlesStatus:
        deps.liveSubtitlesStatus?.() ??
        (config.value.liveSubtitles.enabled
          ? {
              ...DEFAULT_LIVE_SUBTITLES_STATUS,
              ...config.value.liveSubtitles,
              enabled: true,
              state: "starting",
              detail: "Starting live subtitles (RAM-only)…",
            }
          : {
              ...DEFAULT_LIVE_SUBTITLES_STATUS,
              ...config.value.liveSubtitles,
              enabled: false,
              state: "off",
              detail: DEFAULT_LIVE_SUBTITLES_OFF_DETAIL,
            }),
      tacticalOfficer: toTacticalOfficerSettingsView(config.value.tacticalOfficer),
      tacticalOfficerStatus:
        deps.tacticalOfficerStatus?.() ?? createOffTacticalOfficerStatus(config.value.tacticalOfficer),
      windowsAgentPlatform: toWindowsAgentPlatformSettingsView(config.value.windowsAgentPlatform),
      windowsAgentPlatformStatus:
        deps.windowsAgentPlatformStatus?.() ??
        createOffWindowsAgentPlatformStatus(config.value.windowsAgentPlatform),
      webcamPresenceStatus:
        deps.webcamPresenceStatus?.() ??
        (config.value.webcamPresence || config.value.hologramMode
          ? {
              enabled: true,
              state: "starting",
              detail: config.value.hologramMode
                ? "Starting Hologram Mode (RAM-only webcam tracking)…"
                : "Starting local webcam presence…",
              present: false,
              pauseReason: null,
            }
          : {
              enabled: false,
              state: "off",
              detail: "Off (RAM-only — zero frames written to disk or uploaded).",
              present: false,
              pauseReason: null,
            }),
      hotkeys: { ...config.value.hotkeys },
      theseTwo: {
        keepAccessibilityOn: config.value.theseTwo.keepAccessibilityOn,
        readsSelections: process.platform === "linux",
      },
      safeModeNotice: deps.safeModeStatus?.() ?? {
        active: false,
        consecutiveCrashes: 0,
        reason: null,
      },
      updatePolicy: {
        standaloneChecksEnabled: shouldCheckGithubUpdates(),
        channel: detectDistributionChannel(),
      },
      desktopSessionNotice: deps.desktopSessionNotice?.() ?? null,
      ...(lastBootstrapStatus ? { bootstrapStatus: lastBootstrapStatus } : {}),
      encryption: encryptionStatusNow(),
      listeners: (() => {
        const lc = config.value.listeners;
        const rt = deps.listenersStatus?.();
        return {
          localApi: {
            enabled: lc.localApi.enabled,
            running: rt?.localApi.running ?? false,
            host: lc.localApi.host,
            port: lc.localApi.port,
            baseUrl: rt?.localApi.baseUrl ?? null,
            hasToken: lc.localApi.bearerToken.trim().length > 0,
            error: rt?.localApi.error ?? null,
            allowedNamespaces: [...lc.localApi.allowedNamespaces],
            allowedVisibilities: [...lc.localApi.allowedVisibilities],
          },
          mcpServer: {
            enabled: lc.mcpServer.enabled,
            running: rt?.mcpServer.running ?? false,
            host: lc.mcpServer.host,
            port: lc.mcpServer.port,
            baseUrl: rt?.mcpServer.baseUrl ?? null,
            hasToken: lc.mcpServer.bearerToken.trim().length > 0,
            error: rt?.mcpServer.error ?? null,
            transport: lc.mcpServer.transport,
            allowedNamespaces: [...lc.mcpServer.allowedNamespaces],
            allowedVisibilities: [...lc.mcpServer.allowedVisibilities],
          },
          a2a: {
            enabled: lc.a2a.enabled,
            running: rt?.a2a.running ?? false,
            host: lc.a2a.host,
            port: lc.a2a.port,
            baseUrl: rt?.a2a.baseUrl ?? null,
            hasToken: lc.a2a.bearerToken.trim().length > 0,
            lanOptIn: lc.a2a.lanOptIn,
            allowPublicRelay: lc.a2a.allowPublicRelay,
            error: rt?.a2a.error ?? null,
          },
          wyoming: {
            enabled: lc.wyoming.enabled,
            running: rt?.wyoming.running ?? false,
            host: lc.wyoming.host,
            port: rt?.wyoming.port ?? lc.wyoming.port,
            baseUrl: rt?.wyoming.baseUrl ?? null,
            hasToken: lc.wyoming.authToken.trim().length > 0,
            lanOptIn: lc.wyoming.lanOptIn,
            error: rt?.wyoming.error ?? null,
          },
        };
      })(),
      connectors: connectorsViewNow(),
      dreaming: deps.dreamingStatus?.() ?? {
        enabled: config.value.tier10.nightlyHygiene === true,
        localOnly: true,
        running: false,
        lastCheckedAt: null,
        lastReport: null,
      },
      offline: (() => {
        const st = deps.offlineState?.();
        return {
          online: st?.online ?? !config.value.offline.forced,
          mode: st?.mode ?? (config.value.offline.forced ? "offline_reduced" : "normal"),
          forced: st?.forcedOffline ?? config.value.offline.forced,
          autoDetect: st?.autoDetect ?? config.value.offline.autoDetect,
          queuedJobs: st?.queuedJobs ?? 0,
          lastCheckedAt: st?.lastCheckedAt ?? null,
          reachable: st?.reachable ?? null,
          reason: st?.reason ?? null,
        };
      })(),
      sync: syncStatusViewNow(),
      tier10: { ...config.value.tier10 },
      hardware: { ...config.value.hardware },
      ...(deps.resourceGovernor?.()
        ? (() => {
            const gov = deps.resourceGovernor?.();
            if (!gov) return {};
            return {
              vramRecommendation: {
                configuredProfile: config.value.hardware.vramBudgetProfile,
                configuredCpuRamCapMb: config.value.hardware.cpuRamCapMb,
                recommendation: gov.recommendProfile(),
                snapshot: gov.getSnapshot(),
              },
            };
          })()
        : cachedAttachedVramRec
          ? { vramRecommendation: cachedAttachedVramRec }
          : {}),
      customBrain:
        deps.customBrainManager?.()?.list() ?? {
          activeCustomBrainId: config.value.customBrain.activeCustomBrainId,
          models: config.value.customBrain.models.map((entry) => ({
            entry,
            active: config.value.customBrain.activeCustomBrainId === entry.id,
            onDisk: true,
            missingShards: [],
          })),
        },
    };
  }

  /** Public sync pairing & listener snapshot for Settings (strictly whitelisted; zero keys/secrets). */
  function syncStatusViewNow(): SyncSettingsSummaryView {
    const raw = deps.syncStatus?.();
    const sc = config.value.listeners.sync;
    const ls = deps.listenersStatus?.().sync;
    const peers = (raw?.peers ?? []).map((peer) => ({
      nodeId: peer.nodeId,
      label: peer.label,
      endpoint: peer.endpoint,
      fingerprint: peer.fingerprint,
      pairedAt: peer.pairedAt,
      lastSyncedAt: peer.lastSyncedAt ?? null,
    }));
    return {
      initialized: raw?.initialized ?? false,
      nodeId: raw?.nodeId ?? null,
      fingerprint: raw?.fingerprint ?? null,
      pairedPeers: raw?.pairedPeers ?? peers.length,
      peers,
      recordCount: raw?.recordCount ?? 0,
      lastSyncAt: raw?.lastSyncAt ?? null,
      listenerEnabled: raw?.listenerEnabled ?? ls?.enabled ?? sc.enabled,
      listenerRunning: raw?.listenerRunning ?? ls?.running ?? false,
      listenerUrl: raw?.listenerUrl ?? ls?.baseUrl ?? null,
      listenerHost: raw?.listenerHost ?? ls?.host ?? sc.host,
      listenerPort: raw?.listenerPort ?? ls?.port ?? sc.port,
      listenerLanOptIn: raw?.listenerLanOptIn ?? ls?.lanOptIn ?? sc.lanOptIn,
      listenerError: raw?.listenerError ?? ls?.error ?? null,
      activeCode: raw?.activeCode
        ? {
            code: raw.activeCode.code,
            endpoint: raw.activeCode.endpoint,
            nodeId: raw.activeCode.nodeId,
            fingerprint: raw.activeCode.fingerprint,
            expiresAt: raw.activeCode.expiresAt,
            failedAttempts: raw.activeCode.failedAttempts,
            lockedOutSources: raw.activeCode.lockedOutSources,
          }
        : null,
      pendingIncoming: raw?.pendingIncoming
        ? {
            nodeId: raw.pendingIncoming.nodeId,
            label: raw.pendingIncoming.label,
            endpoint: raw.pendingIncoming.endpoint,
            fingerprint: raw.pendingIncoming.fingerprint,
            expiresAt: raw.pendingIncoming.expiresAt,
            localApproval: raw.pendingIncoming.localApproval,
            joinerConfirmed: raw.pendingIncoming.joinerConfirmed,
          }
        : null,
      pendingOutgoing: raw?.pendingOutgoing
        ? {
            ticket: raw.pendingOutgoing.ticket,
            nodeId: raw.pendingOutgoing.nodeId,
            label: raw.pendingOutgoing.label,
            endpoint: raw.pendingOutgoing.endpoint,
            fingerprint: raw.pendingOutgoing.fingerprint,
            expiresAt: raw.pendingOutgoing.expiresAt,
          }
        : null,
    };
  }

  async function probeHardwareView(force: boolean): Promise<HardwareRecommendationView> {
    const GIB = 1024 ** 3;
    const { profile, recommendation } = await benchmarkFirstLaunchHardware(
      // A cache, kept in the user's cache folder: never readable under the data folder.
      hardwareProfileFile(),
      { force },
    );
    deps.resourceGovernor?.()?.setHardwareProfile(profile);
    if (deps.getStageEmbodimentConfig) {
      deps.sendToWindow("stage:embodiment-config", deps.getStageEmbodimentConfig());
    }
    return {
      gpuName: profile.gpuName,
      totalVramGb: Number((profile.totalVramBytes / GIB).toFixed(1)),
      freeVramGb: Number((profile.freeVramBytes / GIB).toFixed(1)),
      systemRamGb: Number((profile.systemRamBytes / GIB).toFixed(1)),
      cpuThreads: profile.cpuThreads,
      memoryBandwidthGbps: profile.memoryBandwidthGbps ?? null,
      recommendedTier: recommendation.tier,
      quantization: recommendation.quantization,
      contextSize: recommendation.contextSize,
      leanMemory: recommendation.leanMemory,
      reason: recommendation.reason,
    };
  }

  /** Switches her standing watch on the screen on or off, and remembers the choice. */
  async function setWatching(on: boolean): Promise<void> {
    try {
      await deps.reach()?.setWatching(on);
      await config.update({ sight: { ...config.value.sight, watch: on } });
    } catch (error) {
      await config.update({ sight: { ...config.value.sight, watch: false } });
      throw error;
    } finally {
      deps.rebuildTrayMenu();
    }
  }

  async function setHearingPc(on: boolean): Promise<void> {
    deps.reach()?.setHearing(on);
    await config.update({ hearing: { ...config.value.hearing, pcAudio: on } });
    deps.rebuildTrayMenu();
  }

  /**
   * Starts or stops her reading of the desktop's notifications, and remembers the choice.
   * Switching it off lets go of every notification she was holding.
   */
  async function setReadingNotices(on: boolean): Promise<void> {
    const noticeWatch = deps.noticeWatch();
    if (on) noticeWatch?.start();
    else noticeWatch?.stop();
    await config.update({ notices: { ...config.value.notices, read: on } });
  }

  /** Opens or closes the station for other devices, and remembers the choice. */
  async function setStationOpen(on: boolean): Promise<void> {
    try {
      await deps.reach()?.setStation(on);
      // Switched off, the account is read from its file: read now what the station left there.
      await rereadStationAccount();
      await config.update({ devices: { ...config.value.devices, station: on } });
    } catch (error) {
      await config.update({ devices: { ...config.value.devices, station: false } });
      throw error;
    } finally {
      deps.rebuildTrayMenu();
    }
  }

  /**
   * His "keep accessibility on" switch (8A). Attached, it alone goes to the daemon, which merges it
   * into its own: this copy's Chrome-note flag may be older than the daemon's. Embedded, the
   * daemon's store is this one, and a top-level key replaces the whole object.
   */
  async function saveKeepAccessibilityOn(on: boolean): Promise<void> {
    const client = deps.attachedClient?.() ?? null;
    if (client === null) {
      await config.update({ theseTwo: { ...config.value.theseTwo, keepAccessibilityOn: on } });
      return;
    }
    const patch = { theseTwo: { keepAccessibilityOn: on } };
    config.applyRemoteSnapshot(await client.call("config.patch", { patch }));
  }

  /** Applies a change from the settings panel the same way the tray menu would. */
  async function applySettings(patch: SettingsPatch): Promise<void> {
    if (patch.searxngUrl !== undefined && patch.searxngUrl !== "") {
      let address: URL;
      try {
        address = new URL(patch.searxngUrl);
      } catch {
        throw new Error("That is not a web address. It should look like http://localhost:8888");
      }
      if (!/^https?:$/.test(address.protocol) || address.username || address.password) {
        throw new Error("The address must start with http:// or https:// and hold no password.");
      }
    }

    if (patch.visionEndpoint !== undefined && patch.visionEndpoint.trim() !== "") {
      const check = validateLoopbackVisionUrl(patch.visionEndpoint);
      if (!check.ok) throw new Error(check.reason);
    }
    if (patch.stageAudio2FaceEndpoint?.trim() && !isLoopbackProbeUrl(patch.stageAudio2FaceEndpoint.trim())) {
      throw new Error("Audio2Face-3D endpoint must be a loopback http(s) URL (127.0.0.1, ::1, localhost).");
    }
    if (patch.stageGestureLsmEndpoint?.trim() && !isLoopbackProbeUrl(patch.stageGestureLsmEndpoint.trim())) {
      throw new Error("GestureLSM endpoint must be a loopback http(s) URL (127.0.0.1, ::1, localhost).");
    }

    const prevInference = config.value.inference;
    const nextInference = patch.inference
      ? (() => {
          const nextBaseUrl =
            patch.inference.baseUrl !== undefined
              ? patch.inference.baseUrl.trim()
              : config.value.inference.baseUrl;
          const nextApiKey = resolveSavedInferenceApiKey(
            config.value.inference.baseUrl,
            config.value.inference.apiKey,
            nextBaseUrl,
            patch.inference.apiKey,
          );
          return {
            ...config.value.inference,
            ...(patch.inference.provider !== undefined ? { provider: patch.inference.provider } : {}),
            ...(patch.inference.preset !== undefined ? { preset: patch.inference.preset } : {}),
            ...(patch.inference.localEngine !== undefined
              ? { localEngine: patch.inference.localEngine }
              : {}),
            baseUrl: nextBaseUrl,
            ...(patch.inference.model !== undefined ? { model: patch.inference.model.trim() } : {}),
            apiKey: nextApiKey,
          };
        })()
      : undefined;
    if (nextInference && nextInference.baseUrl !== "") {
      const checked = classifyInferenceEndpoint(nextInference.baseUrl);
      if (!checked.ok) throw new Error(checked.reason);
    }
    // Only restart/switch the active inference backend (and cancel running research jobs) when the
    // active provider or live OpenAI connection target actually changed—never on unrelated preset/URL edits while local.
    const inferenceActuallyChanged =
      nextInference !== undefined &&
      (nextInference.provider !== prevInference.provider ||
        nextInference.localEngine !== prevInference.localEngine ||
        (nextInference.provider === "openai-compatible" &&
          (nextInference.baseUrl !== prevInference.baseUrl ||
            nextInference.model !== prevInference.model ||
            nextInference.apiKey !== prevInference.apiKey)));

    const leanWas = config.value.leanMemory;
    const nextListeners = patch.listeners
      ? (() => {
          const cur = config.value.listeners;
          const next = {
            localApi: {
              ...cur.localApi,
              ...(patch.listeners?.localApi ?? {}),
              ...(patch.listeners?.localApi?.host !== undefined
                ? { host: patch.listeners.localApi.host.trim() }
                : {}),
            },
            mcpServer: {
              ...cur.mcpServer,
              ...(patch.listeners?.mcpServer ?? {}),
              ...(patch.listeners?.mcpServer?.host !== undefined
                ? { host: patch.listeners.mcpServer.host.trim() }
                : {}),
            },
            a2a: {
              ...cur.a2a,
              ...(patch.listeners?.a2a ?? {}),
              ...(patch.listeners?.a2a?.host !== undefined
                ? { host: patch.listeners.a2a.host.trim() }
                : {}),
            },
            wyoming: {
              ...cur.wyoming,
              ...(patch.listeners?.wyoming ?? {}),
              ...(patch.listeners?.wyoming?.host !== undefined
                ? { host: patch.listeners.wyoming.host.trim() }
                : {}),
            },
            sync: {
              ...cur.sync,
              ...(patch.listeners?.sync ?? {}),
              ...(patch.listeners?.sync?.host !== undefined
                ? { host: patch.listeners.sync.host.trim() }
                : {}),
            },
          };

          const checks = [
            validateListenerBindHost("localApi", next.localApi.host),
            validateListenerBindHost("mcpServer", next.mcpServer.host),
            validateListenerBindHost("a2a", next.a2a.host, {
              lanOptIn: next.a2a.lanOptIn,
              allowPublicHostPolicy: next.a2a.allowPublicRelay,
            }),
            validateListenerBindHost("wyoming", next.wyoming.host, {
              lanOptIn: next.wyoming.lanOptIn,
            }),
            validateListenerBindHost("sync", next.sync.host, {
              lanOptIn: next.sync.lanOptIn,
            }),
          ];
          for (const c of checks) {
            if (!c.ok) throw new Error(c.reason);
          }
          next.localApi.host = (checks[0] as { ok: true; host: string }).host;
          next.mcpServer.host = (checks[1] as { ok: true; host: string }).host;
          next.a2a.host = (checks[2] as { ok: true; host: string }).host;
          next.wyoming.host = (checks[3] as { ok: true; host: string }).host;
          next.sync.host = (checks[4] as { ok: true; host: string }).host;

          if (next.localApi.enabled && !next.localApi.bearerToken.trim()) {
            throw new Error("Generate a bearer token before enabling Local API.");
          }
          if (next.mcpServer.enabled && next.mcpServer.transport !== "http") {
            throw new Error(MCP_STDIO_IN_DAEMON_ERROR);
          }
          if (
            next.mcpServer.enabled &&
            next.mcpServer.transport === "http" &&
            !next.mcpServer.bearerToken.trim()
          ) {
            throw new Error("Generate a bearer token before enabling the HTTP MCP server.");
          }
          if (next.a2a.enabled && !next.a2a.bearerToken.trim()) {
            throw new Error("Generate a bearer token before enabling A2A.");
          }
          if (next.wyoming.enabled && !next.wyoming.authToken.trim()) {
            throw new Error("Generate an auth token before enabling Wyoming.");
          }
          // A token typed into config.json by hand may be weak; the listener would refuse
          // to start with it, so say so here.
          const weakTokens: [boolean, string, string][] = [
            [next.localApi.enabled, "Local API", next.localApi.bearerToken],
            [next.mcpServer.enabled, "MCP server", next.mcpServer.bearerToken],
            [next.wyoming.enabled, "Wyoming", next.wyoming.authToken],
          ];
          for (const [enabled, name, token] of weakTokens) {
            const weakness = enabled ? listenerTokenWeakness(token) : null;
            if (weakness) {
              throw new Error(`The ${name} token is too weak (${weakness}). Generate a new one.`);
            }
          }
          return next;
        })()
      : undefined;
    // Plain values first, in one write.
    const voice = { ...config.value.voice };
    if (patch.speed !== undefined) voice.speed = patch.speed;
    if (patch.speak !== undefined) voice.speak = patch.speak;
    if (patch.alwaysListening !== undefined) voice.alwaysListening = patch.alwaysListening;
    if (patch.needsName !== undefined) voice.needsName = patch.needsName;
    if (patch.otherNames !== undefined) {
      voice.otherNames = patch.otherNames
        .map((name) => name.trim())
        .filter(
          (name) =>
            name.length >= 2 ||
            (name.length === 1 && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(name)),
        );
    }
    if (patch.expressiveGpuTts !== undefined) {
      voice.expressiveGpuTts = applyExpressiveGpuTtsPatch(
        voice.expressiveGpuTts,
        patch.expressiveGpuTts,
      );
    }
    if (patch.voiceStreamingCascade !== undefined) {
      voice.streamingCascade = patch.voiceStreamingCascade;
    }
    if (patch.voiceOmniAudioEar !== undefined) {
      voice.omniAudioEar = patch.voiceOmniAudioEar;
    }
    if (patch.voiceTalkerReasoner !== undefined) {
      voice.talkerReasoner = patch.voiceTalkerReasoner;
    }
    const sightChanged =
      patch.lookWithoutAsking !== undefined ||
      patch.watchSkip !== undefined ||
      patch.nativeVision !== undefined ||
      patch.llamaServerPath !== undefined ||
      patch.visionEndpoint !== undefined;
    const nextCharacter = patch.character
      ? {
          ...config.value.character,
          // The page saves one field at a time. Saving any field of an imported persona the
          // owner has not adopted keeps only what they typed: the imported words they did not
          // touch are cleared, never made theirs by the save.
          ...(config.value.character.untrusted ? characterFreeTextDefaults() : {}),
          ...(patch.character.userAddress !== undefined
            ? { userAddress: sanitizePersonaText(patch.character.userAddress, 40) }
            : {}),
          ...(patch.character.displayName !== undefined
            ? { displayName: sanitizePersonaText(patch.character.displayName, 40) }
            : {}),
          ...(patch.character.greetingStyle !== undefined
            ? { greetingStyle: sanitizePersonaText(patch.character.greetingStyle, 160) }
            : {}),
          ...(patch.character.traits !== undefined
            ? {
                traits: patch.character.traits
                  .map((t) => sanitizePersonaText(t, 160))
                  .filter(Boolean)
                  .slice(0, 8),
              }
            : {}),
          ...(patch.character.speakInThirdPerson !== undefined
            ? { speakInThirdPerson: patch.character.speakInThirdPerson }
            : {}),
          ...(patch.character.bio !== undefined
            ? { bio: sanitizePersonaText(patch.character.bio, 800) }
            : {}),
          source:
            config.value.character.source === "default"
              ? ("custom" as const)
              : config.value.character.source,
          // The owner has edited and saved the persona as shown: from here on it is theirs.
          untrusted: false,
        }
      : undefined;

    await config.update({
      voice,
      ...(sightChanged
        ? {
            sight: {
              ...config.value.sight,
              ...(patch.lookWithoutAsking !== undefined
                ? { withoutAsking: patch.lookWithoutAsking }
                : {}),
              ...(patch.watchSkip !== undefined
                ? {
                    watchSkip: patch.watchSkip
                      .map((name) => name.trim())
                      .filter((name) => name.length >= 2),
                  }
                : {}),
              ...(patch.nativeVision !== undefined ? { nativeVision: patch.nativeVision } : {}),
              ...(patch.llamaServerPath !== undefined
                ? { llamaServerPath: patch.llamaServerPath.trim() }
                : {}),
              ...(patch.visionEndpoint !== undefined
                ? { visionEndpoint: patch.visionEndpoint.trim() }
                : {}),
            },
          }
        : {}),
      ...(nextCharacter !== undefined ? { character: nextCharacter } : {}),
      ...(patch.discardImportedPersona === true ? { importedPersona: null } : {}),
      ...(nextInference !== undefined ? { inference: nextInference } : {}),
      ...(patch.pingPhone !== undefined
        ? { devices: { ...config.value.devices, pingPhone: patch.pingPhone } }
        : {}),
      ...(patch.headsUpMinutes !== undefined
        ? { agenda: { ...config.value.agenda, headsUpMinutes: patch.headsUpMinutes } }
        : {}),
      ...(patch.noticesSkip !== undefined
        ? {
            notices: {
              ...config.value.notices,
              skip: patch.noticesSkip.map((name) => name.trim()).filter((name) => name.length >= 2),
            },
          }
        : {}),
      ...(patch.workInPrograms !== undefined
        ? { hands: { inPrograms: patch.workInPrograms } }
        : {}),
      ...(patch.keepConversations !== undefined
        ? { keepConversations: patch.keepConversations }
        : {}),
      ...(patch.doNotDisturb !== undefined ? { doNotDisturb: patch.doNotDisturb } : {}),
      ...(patch.morningBriefing !== undefined ? { morningBriefing: patch.morningBriefing } : {}),
      ...(patch.thinkingTokens !== undefined ? { thinkingTokens: patch.thinkingTokens } : {}),
      ...(patch.idleUnloadMinutes !== undefined
        ? { idleUnloadMinutes: patch.idleUnloadMinutes }
        : {}),
      ...(patch.yieldToGames !== undefined ? { yieldToGames: patch.yieldToGames } : {}),
      ...(patch.quietInGames !== undefined ? { quietInGames: patch.quietInGames } : {}),
      ...(patch.leanMemory !== undefined ? { leanMemory: patch.leanMemory } : {}),
      ...(patch.fittingTools !== undefined ? { fittingTools: patch.fittingTools } : {}),
      ...(patch.keepTraces !== undefined ? { keepTraces: patch.keepTraces } : {}),
      ...(patch.onboardingComplete !== undefined
        ? { onboardingComplete: patch.onboardingComplete }
        : {}),
      ...(patch.advancedSettings !== undefined
        ? { advancedSettings: patch.advancedSettings }
        : {}),
      ...(patch.windowMode !== undefined ? { windowMode: patch.windowMode } : {}),
      ...(patch.lowPowerStage !== undefined ? { lowPowerStage: patch.lowPowerStage } : {}),
      ...(patch.stageFullFrameRate !== undefined
        ? { stageFullFrameRate: patch.stageFullFrameRate }
        : {}),
      ...(patch.webcamPresence !== undefined ? { webcamPresence: patch.webcamPresence } : {}),
      ...(patch.hologramMode !== undefined ? { hologramMode: patch.hologramMode } : {}),
      ...(patch.windowPerching !== undefined ? { windowPerching: patch.windowPerching } : {}),
      ...(patch.goWhereSheWorks !== undefined ? { goWhereSheWorks: patch.goWhereSheWorks } : {}),
      ...(patch.liveSubtitles !== undefined
        ? {
            liveSubtitles: {
              ...config.value.liveSubtitles,
              ...patch.liveSubtitles,
            },
          }
        : {}),
      ...(patch.selfRepair !== undefined
        ? { selfRepair: { ...config.value.selfRepair, ...patch.selfRepair } }
        : {}),
      ...(patch.tacticalOfficer !== undefined
        ? (() => {
            const cur = config.value.tacticalOfficer;
            const nextGsiEnabled =
              patch.tacticalOfficer.valveGsi?.enabled ?? cur.valveGsi.enabled;
            if (
              nextGsiEnabled &&
              cur.valveGsi.authToken.trim().length < MIN_TACTICAL_GSI_TOKEN_LENGTH
            ) {
              throw new Error(
                "Generate a Valve GSI auth token first before turning on the Valve GSI listener.",
              );
            }
            return {
              tacticalOfficer: {
                enabled: patch.tacticalOfficer.enabled ?? cur.enabled,
                eliteDangerous: {
                  enabled:
                    patch.tacticalOfficer.eliteDangerous?.enabled ?? cur.eliteDangerous.enabled,
                  journalDir:
                    patch.tacticalOfficer.eliteDangerous?.journalDir !== undefined
                      ? patch.tacticalOfficer.eliteDangerous.journalDir.trim().slice(0, 400)
                      : cur.eliteDangerous.journalDir,
                  pollMs:
                    patch.tacticalOfficer.eliteDangerous?.pollMs ?? cur.eliteDangerous.pollMs,
                },
                valveGsi: {
                  enabled: nextGsiEnabled,
                  port: patch.tacticalOfficer.valveGsi?.port ?? cur.valveGsi.port,
                  authToken: cur.valveGsi.authToken,
                },
                simRacing: {
                  enabled: patch.tacticalOfficer.simRacing?.enabled ?? cur.simRacing.enabled,
                  port: patch.tacticalOfficer.simRacing?.port ?? cur.simRacing.port,
                  format: patch.tacticalOfficer.simRacing?.format ?? cur.simRacing.format,
                },
                calloutCooldownSeconds:
                  patch.tacticalOfficer.calloutCooldownSeconds ?? cur.calloutCooldownSeconds,
                maxCalloutsPerFiveMinutes:
                  patch.tacticalOfficer.maxCalloutsPerFiveMinutes ??
                  cur.maxCalloutsPerFiveMinutes,
              },
            };
          })()
        : {}),
      ...(patch.windowsAgentPlatform !== undefined
        ? (() => {
            const cur = config.value.windowsAgentPlatform;
            const nextServerId =
              patch.windowsAgentPlatform.outboundServerId !== undefined
                ? patch.windowsAgentPlatform.outboundServerId.trim().toLowerCase()
                : cur.outboundServerId;
            if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(nextServerId)) {
              throw new Error(
                `Invalid outboundServerId "${nextServerId}": must be 2–64 lowercase letters, digits, '.', '-', or '_'.`,
              );
            }
            const nextApproved =
              patch.windowsAgentPlatform.approvedConnectorIds !== undefined
                ? [
                    ...new Set(
                      patch.windowsAgentPlatform.approvedConnectorIds
                        .map((id) => id.trim().toLowerCase())
                        .filter((id) => id.length > 0 && id.length <= 120),
                    ),
                  ].slice(0, MAX_APPROVED_ODR_CONNECTORS)
                : cur.approvedConnectorIds;
            return {
              windowsAgentPlatform: {
                enabled: patch.windowsAgentPlatform.enabled ?? cur.enabled,
                registerOutboundMcp:
                  patch.windowsAgentPlatform.registerOutboundMcp ?? cur.registerOutboundMcp,
                outboundServerId: nextServerId || DEFAULT_ODR_OUTBOUND_SERVER_ID,
                useBuiltinConnectors:
                  patch.windowsAgentPlatform.useBuiltinConnectors ?? cur.useBuiltinConnectors,
                approvedConnectorIds: nextApproved,
                preferStructuredRoute:
                  patch.windowsAgentPlatform.preferStructuredRoute ?? cur.preferStructuredRoute,
                agentWorkspaceOptIn:
                  patch.windowsAgentPlatform.agentWorkspaceOptIn ?? cur.agentWorkspaceOptIn,
                fallbackConstrainedWorkspace:
                  patch.windowsAgentPlatform.fallbackConstrainedWorkspace ??
                  cur.fallbackConstrainedWorkspace,
              },
            };
          })()
        : {}),
      ...(patch.hotkeys !== undefined
        ? {
            hotkeys: {
              pushToTalk: (patch.hotkeys.pushToTalk ?? config.value.hotkeys.pushToTalk).trim().slice(0, 40),
              summonHide: (patch.hotkeys.summonHide ?? config.value.hotkeys.summonHide).trim().slice(0, 40),
              clickThrough: (patch.hotkeys.clickThrough ?? config.value.hotkeys.clickThrough).trim().slice(0, 40),
              markSelection: (patch.hotkeys.markSelection ?? config.value.hotkeys.markSelection)
                .trim()
                .slice(0, 40),
              dismissMarks: (patch.hotkeys.dismissMarks ?? config.value.hotkeys.dismissMarks)
                .trim()
                .slice(0, 40),
            },
          }
        : {}),
      ...(patch.tier10 !== undefined
        ? { tier10: { ...config.value.tier10, ...patch.tier10 } }
        : {}),
      ...(nextListeners !== undefined ? { listeners: nextListeners } : {}),
      ...(patch.connectors !== undefined
        ? {
            connectors: (() => {
              const cur = config.value.connectors;
              const nowIso = new Date().toISOString();
              const mergeEntry = <
                T extends {
                  enabled: boolean;
                  scopeConfirmed: boolean;
                  scopeConfirmedAt: string | null;
                  sources: string[];
                },
              >(
                prev: T,
                p?: { enabled?: boolean; scopeConfirmed?: boolean; sources?: string[] },
              ): T => {
                if (!p) return prev;
                if (p.enabled === true && p.scopeConfirmed !== true) {
                  throw new Error("Explicit scopeConfirmed: true is required before enabling a connector.");
                }
                const nextEnabled = p.enabled !== undefined ? p.enabled : prev.enabled;
                const nextScopeConfirmed =
                  nextEnabled === false
                    ? false
                    : p.scopeConfirmed !== undefined
                      ? p.scopeConfirmed
                      : prev.scopeConfirmed;
                return {
                  ...prev,
                  enabled: nextEnabled && nextScopeConfirmed,
                  scopeConfirmed: nextScopeConfirmed,
                  scopeConfirmedAt: nextScopeConfirmed
                    ? (prev.scopeConfirmedAt ?? nowIso)
                    : null,
                  ...(p.sources !== undefined ? { sources: [...p.sources] } : {}),
                };
              };
              const pc = patch.connectors;
              if (!pc) return cur;
              return {
                files: {
                  ...mergeEntry(cur.files, pc.files),
                  ...(pc.files?.approvedRoots !== undefined
                    ? { approvedRoots: [...pc.files.approvedRoots] }
                    : {}),
                },
                email: mergeEntry(cur.email, pc.email),
                chat: mergeEntry(cur.chat, pc.chat),
                browser: mergeEntry(cur.browser, pc.browser),
                calendar: mergeEntry(cur.calendar, pc.calendar),
                transcript: mergeEntry(cur.transcript, pc.transcript),
                screenTimeline: mergeEntry(cur.screenTimeline, pc.screenTimeline),
              };
            })(),
          }
        : {}),
      ...(patch.offline !== undefined
        ? {
            offline: {
              ...config.value.offline,
              ...(patch.offline.forced !== undefined ? { forced: patch.offline.forced } : {}),
              ...(patch.offline.autoDetect !== undefined
                ? { autoDetect: patch.offline.autoDetect }
                : {}),
            },
          }
        : {}),
      ...(patch.ambientPresence !== undefined
        ? {
            ambientPresence: (() => {
              const cur = config.value.ambientPresence;
              const p = patch.ambientPresence;
              const trimmedToken =
                typeof p.homeAssistantToken === "string" ? p.homeAssistantToken.trim() : "";
              const nextToken =
                p.clearHomeAssistantToken === true
                  ? ""
                  : trimmedToken.length > 0 && trimmedToken !== MASKED_SECRET
                    ? trimmedToken
                    : cur.homeAssistantToken;
              return {
                ...cur,
                ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
                ...(p.homeAssistantUrl !== undefined
                  ? { homeAssistantUrl: p.homeAssistantUrl.trim() }
                  : {}),
                homeAssistantToken: nextToken,
                ...(p.certSha256 !== undefined ? { certSha256: p.certSha256.trim() } : {}),
                ...(p.scenes !== undefined ? { scenes: { ...cur.scenes, ...p.scenes } } : {}),
                ...(p.debounceMs !== undefined ? { debounceMs: p.debounceMs } : {}),
                ...(p.hysteresisMs !== undefined ? { hysteresisMs: p.hysteresisMs } : {}),
              };
            })(),
          }
        : {}),
      ...(patch.hardware !== undefined
        ? {
            hardware: {
              ...config.value.hardware,
              ...(patch.hardware.vramBudgetProfile !== undefined
                ? { vramBudgetProfile: patch.hardware.vramBudgetProfile }
                : {}),
              ...(patch.hardware.cpuRamCapMb !== undefined
                ? { cpuRamCapMb: patch.hardware.cpuRamCapMb }
                : {}),
            },
          }
        : {}),
      ...(patch.stageOculesicsGaze !== undefined || patch.stageNeuralFaceGesture !== undefined || patch.stageAudio2FaceEndpoint !== undefined || patch.stageGestureLsmEndpoint !== undefined
        ? {
            stage: {
              ...config.value.stage,
              ...(patch.stageOculesicsGaze !== undefined ? { oculesicsGaze: patch.stageOculesicsGaze } : {}),
              ...(patch.stageNeuralFaceGesture !== undefined ? { neuralFaceGesture: patch.stageNeuralFaceGesture } : {}),
              ...(patch.stageAudio2FaceEndpoint !== undefined ? { audio2faceEndpoint: patch.stageAudio2FaceEndpoint.trim() } : {}),
              ...(patch.stageGestureLsmEndpoint !== undefined ? { gestureLsmEndpoint: patch.stageGestureLsmEndpoint.trim() } : {}),
            },
          }
        : {}),
      ...(patch.strictVerifiedMode !== undefined
        ? {
            strictVerifiedMode: {
              ...config.value.strictVerifiedMode,
              ...patch.strictVerifiedMode,
            },
          }
        : {}),
      ...(patch.sdft !== undefined
        ? {
            sdft: {
              ...config.value.sdft,
              ...patch.sdft,
            },
          }
        : {}),
      ...(patch.searxngUrl !== undefined ||
      patch.braveApiKey !== undefined ||
      patch.braveMonthlyLimit !== undefined
        ? {
            search: {
              ...config.value.search,
              ...(patch.braveMonthlyLimit !== undefined
                ? { braveMonthlyLimit: patch.braveMonthlyLimit }
                : {}),
              searxngUrl:
                patch.searxngUrl !== undefined
                  ? patch.searxngUrl || null
                  : config.value.search.searxngUrl,
              braveApiKey:
                patch.braveApiKey !== undefined
                  ? patch.braveApiKey || null
                  : config.value.search.braveApiKey,
            },
          }
        : {}),
    });
    const keepOn = patch.theseTwo?.keepAccessibilityOn;
    if (keepOn !== undefined) await saveKeepAccessibilityOn(keepOn);

    const engine = deps.engine();
    const initiative = deps.initiative();
    // Then the ones that have something to do besides being written down.
    if (patch.doNotDisturb === false) initiative?.release();
    // Told to stop keeping quiet in the middle of a game: what was held comes out now.
    if (patch.quietInGames === false) {
      initiative?.release("While you were keeping quiet for the game");
    }
    if (patch.idleUnloadMinutes !== undefined)
      engine?.setIdleUnload(patch.idleUnloadMinutes * 60_000);
    if (patch.yieldToGames !== undefined) {
      engine?.setGameWatch(patch.yieldToGames ? gameOnCard : undefined);
    }
    if (patch.leanMemory !== undefined && patch.leanMemory !== leanWas) {
      deps.chooseLean(patch.leanMemory);
    }
    if (patch.alwaysListening !== undefined) deps.sendToWindow("ui:listen", patch.alwaysListening);
    if (
      patch.speed !== undefined ||
      patch.voiceStreamingCascade !== undefined ||
      patch.voiceOmniAudioEar !== undefined ||
      patch.voiceTalkerReasoner !== undefined
    ) {
      await deps.createVoice();
    }
    if (patch.handsOff !== undefined) {
      connectorsSyncHandle?.notifyHandsOff(patch.handsOff === true);
      await deps.setHandsOff(patch.handsOff);
    }
    // Each of these can fail by itself (no helper, a port in use). One failing must not
    // keep the others, or the settings further down, from being applied; the first
    // failure is reported once everything else is done.
    let failure: unknown = null;
    const attempt = async (change: () => Promise<void>): Promise<void> => {
      try {
        await change();
      } catch (error) {
        failure ??= error;
      }
    };
    if (patch.watch !== undefined) await attempt(() => setWatching(patch.watch === true));
    if (patch.hearPc !== undefined) await attempt(() => setHearingPc(patch.hearPc === true));
    if (patch.readNotices !== undefined) {
      await attempt(() => setReadingNotices(patch.readNotices === true));
    }
    if (patch.station !== undefined) await attempt(() => setStationOpen(patch.station === true));
    if (patch.listeners !== undefined) {
      await attempt(async () => {
        await deps.onListenersChanged?.();
      });
    }
    if (patch.connectors !== undefined) {
      await attempt(async () => {
        await deps.onConnectorsChanged?.();
      });
    }
    if (patch.tier10?.nightlyHygiene !== undefined) {
      deps.onDreamingChanged?.();
    }
    if (patch.offline !== undefined) {
      deps.onOfflineChanged?.();
    }
    if (patch.ambientPresence !== undefined) {
      await attempt(async () => {
        await deps.onAmbientPresenceChanged?.();
      });
    }
    if (patch.selfRepair !== undefined) {
      await attempt(async () => {
        await deps.onSelfRepairChanged?.();
      });
    }
    if (patch.hardware !== undefined) {
      deps.resourceGovernor?.()?.setVramBudgetProfile(() => config.value.hardware.vramBudgetProfile);
      deps.onCustomBrainChanged?.();
    }
    if (patch.startAtLogin !== undefined) {
      await setStartAtLogin(patch.startAtLogin);
      startAtLogin = patch.startAtLogin;
    }
    if (patch.brain !== undefined && patch.brain !== config.value.brain) {
      deps.chooseBrain(patch.brain);
    }
    if (
      patch.windowMode !== undefined ||
      patch.lowPowerStage !== undefined ||
      patch.stageFullFrameRate !== undefined ||
      patch.webcamPresence !== undefined ||
      patch.hologramMode !== undefined ||
      patch.windowPerching !== undefined ||
      patch.goWhereSheWorks !== undefined ||
      patch.stageOculesicsGaze !== undefined ||
      patch.stageNeuralFaceGesture !== undefined ||
      patch.stageAudio2FaceEndpoint !== undefined ||
      patch.stageGestureLsmEndpoint !== undefined
    ) {
      deps.applyStageOptions?.();
      if (patch.stageOculesicsGaze !== undefined || patch.stageNeuralFaceGesture !== undefined || patch.stageAudio2FaceEndpoint !== undefined || patch.stageGestureLsmEndpoint !== undefined) {
        const payload = deps.getStageEmbodimentConfig?.() ?? {
          oculesicsGaze: config.value.stage.oculesicsGaze !== false,
          neuralFaceGesture: config.value.stage.neuralFaceGesture === true,
          audio2FaceEndpointUrl: config.value.stage.audio2faceEndpoint,
          gestureEndpointUrl: config.value.stage.gestureLsmEndpoint,
        };
        deps.sendToWindow("stage:embodiment-config", payload);
        sendNeuralAnimationStatus();
      }
    }
    if (patch.sdft !== undefined) {
      deps.onDreamingChanged?.();
    }
    if (patch.liveSubtitles !== undefined) {
      deps.onLiveSubtitlesChanged?.();
    }
    if (
      patch.tacticalOfficer !== undefined ||
      patch.handsOff !== undefined ||
      patch.doNotDisturb !== undefined
    ) {
      await attempt(async () => {
        await deps.onTacticalOfficerChanged?.();
      });
    }
    if (
      patch.windowsAgentPlatform !== undefined ||
      patch.handsOff !== undefined ||
      patch.listeners !== undefined
    ) {
      await attempt(async () => {
        await deps.onWindowsAgentPlatformChanged?.();
      });
    }
    if (patch.hotkeys !== undefined) {
      const hotkeyResult = deps.applyHotkeys?.();
      if (hotkeyResult && hotkeyResult.failed.length > 0) {
        failure ??= new Error(
          `Could not register shortcut: ${hotkeyResult.failed.join(", ")}. Another app may already be using it.`,
        );
      }
    }
    if (patch.language !== undefined && patch.language !== config.value.language) {
      deps.chooseLanguage(patch.language);
    }
    if (patch.character !== undefined) {
      deps.onCharacterChanged?.();
    }
    if (inferenceActuallyChanged) {
      await deps.onInferenceChanged?.();
    }
    if (
      patch.nativeVision !== undefined ||
      patch.llamaServerPath !== undefined ||
      patch.visionEndpoint !== undefined
    ) {
      deps.visionSidecar?.()?.resetBackoff();
      void deps.visionSidecar?.()?.dispose().catch(() => undefined);
    }
    if (patch.voice !== undefined) {
      const designedVoices = deps.designedVoices();
      const design =
        patch.voice.engine === "full" && designedVoices.includes(patch.voice.design)
          ? patch.voice.design
          : config.value.voice.design;
      deps.chooseVoice(patch.voice.engine, design);
    }
    deps.rebuildTrayMenu();
    if (failure) throw failure instanceof Error ? failure : new Error(String(failure));
  }

  function openSettings(): void {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.show();
      settingsWindow.focus();
      return;
    }
    const window = new BrowserWindow({
      // Wide enough for the category rail beside the panels (settings.css, 900px and up).
      width: 1000,
      height: 820,
      minWidth: 380,
      minHeight: 420,
      show: false,
      autoHideMenuBar: true,
      // The page's own deep-space colour (theme.css --void), so opening it does not flash.
      backgroundColor: "#071225",
      title: "Astra Navi Desktop settings",
      webPreferences: buildHardenedWebPreferences({
        preload: join(import.meta.dirname, "../preload/settings.cjs"),
        isPackaged: app.isPackaged,
      }),
    });
    settingsWindow = window;
    settingsSurfaceController?.dispose();
    settingsSurfaceController = attachNativeSurfaceController(window, {
      windowRole: "settings",
      isTransparentOverlay: false,
      gameModeYield: settingsGameModeYield || Boolean(deps.isFullscreenGameActive?.()),
    });
    window.removeMenu();
    window.once("ready-to-show", () => window.show());
    window.on("closed", () => {
      settingsSurfaceController?.dispose();
      settingsSurfaceController = null;
      avatarStudioStageYield.releaseAll("settings-window-closed");
      if (settingsWindow === window) settingsWindow = null;
    });
    window.webContents.on("render-process-gone", () => {
      avatarStudioStageYield.releaseAll("settings-renderer-crashed");
    });
    // The page is the app's own and goes nowhere else.
    attachNavigationGuards(window.webContents, { kind: "deny-all" });
    void window.loadURL(`${deps.appOrigin}/settings.html?tab=companion`);
  }

  /**
   * Settings may only be read or changed by the settings window. Her own window shows
   * text a model wrote; it must never be able to reach these.
   */
  function fromSettingsWindow(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
    return (
      settingsWindow !== null &&
      !settingsWindow.isDestroyed() &&
      event.sender === settingsWindow.webContents
    );
  }

  function assertSettingsWindow(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): void {
    if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
  }

  function sendDownloadProgress(status: ModelDownloadStatusView): void {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.webContents.send("settings:download-progress", status);
    }
  }

  function sendWebcamStatus(status: WebcamPresenceStatus): void {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.webContents.send("settings:webcam-status", status);
    }
  }

  function sendNeuralAnimationStatus(status?: StageNeuralAnimationTelemetry): void {
    const next = status ?? deps.getNeuralAnimationStatus?.();
    if (next && settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.webContents.send("settings:neural-animation-status", next);
    }
  }

  function sendPerchStatus(status: PerchStatus): void {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.webContents.send("settings:perch-status", status);
    }
  }

  function sendSubtitlesStatus(status: LiveSubtitlesStatus): void {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.webContents.send("settings:subtitles-status", status);
    }
  }

  function sendTacticalStatus(status?: TacticalOfficerStatus): void {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      const next =
        status ??
        deps.tacticalOfficerStatus?.() ??
        createOffTacticalOfficerStatus(config.value.tacticalOfficer);
      settingsWindow.webContents.send("settings:tactical-status", next);
    }
  }

  function sendWindowsAgentStatus(status?: WindowsAgentPlatformStatus): void {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      const next =
        status ??
        deps.windowsAgentPlatformStatus?.() ??
        createOffWindowsAgentPlatformStatus(config.value.windowsAgentPlatform);
      settingsWindow.webContents.send("settings:windows-agent-status", next);
    }
  }

  function sendSyncStatus(status?: SyncSettingsSummaryView): void {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.webContents.send("settings:sync-status", status ?? syncStatusViewNow());
    }
  }

  function sendCustomBrainDownloadProgress(progress: CustomBrainDownloadProgressView): void {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.webContents.send(CUSTOM_BRAIN_IPC_CHANNELS.downloadProgress, progress);
    }
  }

  async function exportSupportBundleNow(): Promise<SupportBundleResultView> {
    return exportSupportBundle({
      deps,
      probeHardware: probeHardwareView,
      stationUsername: () => stationAccount()?.username ?? null,
    });
  }

  function registerSettingsIpc(): void {
    ipcMain.handle("settings:load", async (event): Promise<SettingsView> => {
      assertSettingsWindow(event);
      lastBootstrapStatus = await checkBootstrapStatus().catch(() => lastBootstrapStatus);
      // Auto-hydrate live VRAM profile in embedded or attached mode so the Brain/Mind card
      // displays detected VRAM on initial Control Center load without waiting for Refresh.
      const gov = deps.resourceGovernor?.();
      const remote = deps.attachedClient?.();
      if (gov) {
        if (gov.getSnapshot().totalVramBytes === 0 && deps.hydrateHardwareProfile) {
          await deps.hydrateHardwareProfile().catch(() => undefined);
        }
      } else if (remote) {
        try {
          cachedAttachedVramRec = await remote.call<HardwareRecommendProfileResponse>(
            CUSTOM_BRAIN_RPC_METHODS.recommendProfile,
            {},
          );
        } catch {
          // Non-fatal: keep previous cached recommendation or placeholder.
        }
      }
      return settingsView();
    });
    ipcMain.handle("settings:save", async (event, patch: unknown): Promise<SettingsView> => {
      assertSettingsWindow(event);
      if (deps.encryptionLockState?.()?.locked) {
        throw new Error(SETTINGS_LOCKED_NOTHING_SAVED);
      }
      const parsed = SettingsPatchSchema.safeParse(patch);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const detail = issue?.code === "custom" && issue.message ? issue.message : null;
        throw new Error(detail ?? "That setting could not be understood.");
      }
      await applySettings(parsed.data);
      return settingsView();
    });
    ipcMain.handle("settings:forget-conversations", async (event): Promise<SettingsView> => {
      assertSettingsWindow(event);
      await deps.forgetConversations();
      return settingsView();
    });
    ipcMain.handle("settings:traces", (event): ShownTrace[] => {
      assertSettingsWindow(event);
      return forShow(deps.traces.list());
    });
    ipcMain.on("settings:open", (event, page: unknown) => {
      if (!fromSettingsWindow(event)) return;
      const show =
        page === "learned"
          ? deps.showLearned
          : page === "actions"
            ? deps.showActions
            : page === "self-check"
              ? deps.showSelfCheck
              : null;
      void show?.().catch((error: unknown) => console.error(error));
    });
    ipcMain.handle(
      "settings:hardware-profile",
      async (event, force?: unknown): Promise<HardwareRecommendationView> => {
        assertSettingsWindow(event);
        return probeHardwareView(force === true);
      },
    );
    ipcMain.handle(
      "settings:preview-voice",
      async (event, name: unknown): Promise<string | null> => {
        assertSettingsWindow(event);
        if (typeof name !== "string" || !/^[a-z0-9_-]{1,40}$/.test(name)) return null;
        try {
          const wav = await readFile(
            join(resolveBundledRoot(app.getAppPath()), "assets", "voice", `${name}.wav`),
          );
          return `data:audio/wav;base64,${wav.toString("base64")}`;
        } catch {
          return null;
        }
      },
    );
    ipcMain.on("settings:preview-avatar", (event) => {
      if (!fromSettingsWindow(event)) return;
      deps.showAvatarWindow?.();
    });
    ipcMain.on("settings:import-model", (event) => {
      if (!fromSettingsWindow(event)) return;
      void deps.importModel?.();
    });
    ipcMain.handle(
      "settings:run-bootstrap",
      async (
        event,
        task: unknown,
      ): Promise<{ ok: boolean; summary: string[]; status: BootstrapStatusView }> => {
        assertSettingsWindow(event);
        const allowed: readonly BootstrapTask[] = ["voice", "ocr", "launcher", "browser-bridge", "all"];
        if (typeof task !== "string" || !allowed.includes(task as BootstrapTask)) {
          throw new Error("Unsupported setup task.");
        }
        const res = await runBootstrapTask(task as BootstrapTask);
        lastBootstrapStatus = await checkBootstrapStatus();
        return { ok: res.ok, summary: res.summary, status: lastBootstrapStatus };
      },
    );
    ipcMain.handle("settings:run-policy-audit", async (event): Promise<PolicyAuditSummaryView> => {
      assertSettingsWindow(event);
      let standingOrders: StandingOrder[] = [];
      try {
        const raw = JSON.parse(await readFile(ordersFile(), "utf8")) as {
          orders?: StandingOrder[];
        };
        if (Array.isArray(raw.orders)) standingOrders = raw.orders;
      } catch {
        // empty orders file is valid during initial setup
      }
      const report = auditSecurityRules({ config: config.value, standingOrders });
      return {
        ok: report.ok,
        counts: report.counts,
        findings: report.findings.map((f) => ({
          code: f.code,
          severity: f.severity,
          subject: f.subject,
          message: f.message,
          remediation: f.remediation,
        })),
      };
    });
    ipcMain.handle(
      "settings:export-support-bundle",
      async (event): Promise<SupportBundleResultView> => {
        assertSettingsWindow(event);
        return exportSupportBundleNow();
      },
    );
    ipcMain.handle("settings:check-updates", async (event): Promise<UpdateCheckResult> => {
      assertSettingsWindow(event);
      if (deps.checkSignedUpdates) {
        return deps.checkSignedUpdates();
      }
      const enc = deps.encryptedStore?.() ?? null;
      const floorStore = enc ? new UpdateFloorStore({ encryptedStore: enc }) : undefined;
      const res = await checkSignedRuntimeUpdate({
        currentVersion: app.getVersion(),
        manifestUrl: DEFAULT_SIGNED_MANIFEST_URL,
        trustedPublicKeysPem: DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM,
        ...(floorStore ? { floorStore } : {}),
      });
      return {
        status: res.status,
        channel: res.channel,
        currentVersion: res.currentVersion,
        ...(res.latestVersion !== undefined ? { latestVersion: res.latestVersion } : {}),
        ...(res.releaseUrl !== undefined ? { releaseUrl: res.releaseUrl } : {}),
        ...(res.reason !== undefined ? { reason: res.reason } : {}),
      };
    });
    ipcMain.handle("settings:clear-safe-mode", async (event): Promise<SettingsView> => {
      assertSettingsWindow(event);
      await deps.clearSafeMode?.();
      return settingsView();
    });
    ipcMain.handle(
      "settings:export-profile",
      async (event, raw: unknown): Promise<ProfileBackupActionResult> => {
        assertSettingsWindow(event);
        const parsed = ProfileBackupPassphraseSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            ok: false,
            canceled: false,
            error: "Profile backup passphrase is required and cannot be empty or whitespace-only.",
          };
        }
        const owner = settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow : undefined;
        const stamp = new Date().toISOString().slice(0, 10);
        const saveOptions: Electron.SaveDialogOptions = {
          title: "Export Astra Navi Profile Backup",
          defaultPath: `astra-navi-profile-${stamp}.anprof`,
          filters: [{ name: "Astra Navi Profile Backup", extensions: ["anprof"] }],
        };
        const picked = owner
          ? await dialog.showSaveDialog(owner, saveOptions)
          : await dialog.showSaveDialog(saveOptions);
        if (picked.canceled || !picked.filePath) {
          return { ok: false, canceled: true };
        }
        try {
          const targetDir = deps.encryptionLockState?.()?.dataDir || dataDir();
          const summary = await exportProfileBackup(targetDir, picked.filePath, {
            passphrase: parsed.data.passphrase,
            encryptedStore: deps.encryptedStore?.() ?? undefined,
          });
          return { ok: true, canceled: false, path: picked.filePath, summary };
        } catch (error) {
          return {
            ok: false,
            canceled: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    /**
     * A restore that stopped her and then could not go through: the user is told why, and
     * the app restarts, since she cannot be started again in place. `asItWas` is false when
     * some files could not be put back; `why` then names them and where their copies are.
     */
    const restartAfterFailedRestore = async (
      owner: BrowserWindow | undefined,
      why: string,
      asItWas = true,
    ): Promise<void> => {
      const told: Electron.MessageBoxOptions = {
        type: "error",
        buttons: ["Restart"],
        title: "Profile not restored",
        message: "Your profile was not restored. Astra Navi Desktop will now restart.",
        detail: asItWas ? `${why}\n\nYour profile is as it was before.` : why,
        noLink: true,
      };
      await (owner ? dialog.showMessageBox(owner, told) : dialog.showMessageBox(told)).catch(
        () => undefined,
      );
      setTimeout(() => deps.relaunchAfterRestore?.(), 250);
    };
    ipcMain.handle(
      "settings:import-profile",
      async (event, raw: unknown): Promise<ProfileRestoreActionResult> => {
        assertSettingsWindow(event);
        const parsed = ProfileBackupPassphraseSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            ok: false,
            canceled: false,
            error: "Profile backup passphrase is required and cannot be empty or whitespace-only.",
          };
        }
        const owner = settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow : undefined;
        const openOptions: Electron.OpenDialogOptions = {
          title: "Restore Astra Navi Profile Backup",
          properties: ["openFile"],
          filters: [{ name: "Astra Navi Profile Backup", extensions: ["anprof"] }],
        };
        const picked = owner
          ? await dialog.showOpenDialog(owner, openOptions)
          : await dialog.showOpenDialog(openOptions);
        if (picked.canceled || picked.filePaths.length === 0) {
          return { ok: false, canceled: true };
        }
        const filePath = picked.filePaths[0];
        if (!filePath) return { ok: false, canceled: true };
        let stoppedForRestore = false;
        try {
          const inspected = await inspectProfileBackup(filePath, {
            passphrase: parsed.data.passphrase,
          });
          const confirmOptions: Electron.MessageBoxOptions = {
            type: "question",
            buttons: ["Restore & Restart", "Cancel"],
            defaultId: 0,
            cancelId: 1,
            title: "Restore profile backup?",
            message: `Restore ${inspected.files.length} files from backup dated ${inspected.exportedAt}?`,
            detail:
              "Your current state will first be backed up into pre-restore-backups/, then replaced and Astra Navi Desktop will restart to reload your profile cleanly.",
            noLink: true,
          };
          const { response } = owner
            ? await dialog.showMessageBox(owner, confirmOptions)
            : await dialog.showMessageBox(confirmOptions);
          if (response !== 0) return { ok: false, canceled: true };

          // Taken before she is stopped: stopping lets go of the store her data is sealed with.
          const targetDir = deps.encryptionLockState?.()?.dataDir || dataDir();
          const targetEncryptedStore = deps.encryptedStore?.() ?? undefined;
          const isLocked = Boolean(deps.encryptionLockState?.()?.locked);

          // She is stopped, and her data folder frozen, before anything in it is replaced: a
          // reply still being finished would otherwise save its own conversation, journal and
          // database rows over the restored ones. If she cannot be stopped, nothing is replaced.
          try {
            await deps.beforeProfileRestore?.();
          } catch (error) {
            const why = error instanceof Error ? error.message : String(error);
            if (error instanceof ProfileQuiesceError && !error.restartNeeded) {
              return { ok: false, canceled: false, error: `Restore was not started. ${why}` };
            }
            await restartAfterFailedRestore(owner, `Restore was not started. ${why}`);
            return { ok: false, canceled: false, error: `Restore was not started. ${why}` };
          }
          stoppedForRestore = true;
          let lockedRecoveryKeyring:
            | { keyring: KeyringSecretBackend; secretBackend?: LocalSecretBackendProbe }
            | undefined;
          if (!targetEncryptedStore && isLocked) {
            const keyringCtx = deps.recoveryTargetKeyring?.();
            if (!keyringCtx?.keyring) {
              throw new KeyUnavailableError({
                reason: "keyring_unavailable",
                dataDir: targetDir,
                existingCiphertextFiles: detectExistingCiphertextSync(targetDir),
              });
            }
            lockedRecoveryKeyring = {
              keyring: keyringCtx.keyring,
              secretBackend: keyringCtx.secretBackend,
            };
          }

          const result = await importProfileBackup(filePath, targetDir, {
            passphrase: parsed.data.passphrase,
            ...(targetEncryptedStore ? { targetEncryptedStore } : {}),
            ...(lockedRecoveryKeyring ? { lockedRecoveryKeyring } : {}),
          });
          // What the user should know about the restored profile is shown before the restart:
          // the Settings window, and its status line, close with it.
          if (result.notes.length > 0) {
            const told: Electron.MessageBoxOptions = {
              type: "info",
              buttons: ["Restart"],
              title: "Profile restored",
              message: `Restored ${result.restoredFiles.length} files. Astra Navi Desktop will now restart.`,
              detail: result.notes.join("\n\n"),
              noLink: true,
            };
            await (owner ? dialog.showMessageBox(owner, told) : dialog.showMessageBox(told)).catch(
              () => undefined,
            );
          }
          setTimeout(() => deps.relaunchAfterRestore?.(), 250);
          return { ok: true, canceled: false, path: filePath, result };
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error);
          // The restore put back what it had changed, but she is stopped and her data folder
          // frozen: the app has to restart to work again.
          if (stoppedForRestore) {
            await restartAfterFailedRestore(
              owner,
              `Restore failed. ${why}`,
              !(error instanceof ProfileRestoreRollbackError),
            );
          }
          return { ok: false, canceled: false, error: why };
        }
      },
    );
    const assertDataUnlocked = (actionLabel: string): void => {
      const lock = deps.encryptionLockState?.();
      if (lock?.locked) {
        throw new Error(
          lock.message?.trim() ||
            `Her encrypted data is locked; unlock it before ${actionLabel}.`,
        );
      }
    };
    const isDataLocked = (): boolean => Boolean(deps.encryptionLockState?.()?.locked);

    registerVoiceHardwareIpc({
      config,
      assertSettingsWindow,
      assertDataUnlocked,
      settingsView,
      reach: deps.reach,
      board: deps.board,
      getStationAccountAtRest: () => stationAccountAtRest,
      rereadStationAccount,
      clearResetAsked: () => {
        resetAsked = null;
      },
      micHotplugState: deps.micHotplugState,
      selectMicDevice: deps.selectMicDevice,
      callHushingState: deps.callHushingState,
      expressiveTtsStatus: deps.expressiveTtsStatus,
      dataDir: deps.dataDir,
    });

    registerVocabularyIpc({
      config,
      assertSettingsWindow,
      isDataLocked,
      settingsView,
      attachedClient: deps.attachedClient,
      sayWord: deps.sayWord,
    });

    registerCompanionSoulIpc({
      config,
      assertSettingsWindow,
      assertDataUnlocked,
      getSettingsWindow: () => settingsWindow,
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

    registerCloudCascadeIpc({
      config,
      assertSettingsWindow,
      assertDataUnlocked,
      isDataLocked,
      settingsView,
      engine: deps.engine,
      chooseBrain: deps.chooseBrain,
      allowHelperModel: deps.allowHelperModel,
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
      sendDownloadProgress,
      sendCustomBrainDownloadProgress,
      rebuildTrayMenu: deps.rebuildTrayMenu,
    });

    registerMissionRecoveryIpc({
      config,
      assertSettingsWindow,
      assertDataUnlocked,
      getSettingsWindow: () => settingsWindow,
      settingsView,
      board: deps.board,
      approveMissionRecovery: deps.approveMissionRecovery,
      rejectMissionRecovery: deps.rejectMissionRecovery,
      attachedClient: deps.attachedClient,
      onTacticalOfficerChanged: deps.onTacticalOfficerChanged,
      windowsAgentPlatform: deps.windowsAgentPlatform,
      windowsAgentPlatformStatus: deps.windowsAgentPlatformStatus,
      onWindowsAgentPlatformChanged: deps.onWindowsAgentPlatformChanged,
      sendWindowsAgentStatus,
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
      encryptionStatusNow,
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

    connectorsSyncHandle = registerConnectorsSyncIpc({
      config,
      assertSettingsWindow,
      assertDataUnlocked,
      isDataLocked,
      isHandsOff: () => config.value.handsOff === true,
      sealedDataDir: () => deps.dataDir?.() || dataDir(),
      settingsView,
      connectorsViewNow,
      syncStatusViewNow,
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
      stageContextYield: avatarStudioStageYield,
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
      attachedClient: deps.attachedClient,
    });

    let fallbackProjectLedger: ProjectWatchLedger | null = null;
    const resolveProjectLedger = async (): Promise<ProjectWatchLedger> => {
      const injected = deps.projectWatchLedger?.() ?? null;
      const target =
        injected ??
        (fallbackProjectLedger ??= new ProjectWatchLedger(
          join(deps.dataDir?.() || dataDir(), "project-watch-ledger.json"),
          { encryptedStore: deps.encryptedStore?.() ?? null, isLocked: isDataLocked },
        ));
      if (!isDataLocked()) await target.ensureLoaded();
      return target;
    };
    const asRecord = (raw: unknown): Record<string, unknown> =>
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};

    ipcMain.handle("settings:project-watch-list", async (event) => {
      assertSettingsWindow(event);
      assertDataUnlocked("reading tracked projects");
      const client = deps.attachedClient?.() ?? null;
      if (client) return client.call("projectWatch.list", {});
      return (await resolveProjectLedger()).list();
    });
    ipcMain.handle("settings:project-watch-select", async (event, raw: unknown) => {
      assertSettingsWindow(event);
      assertDataUnlocked("selecting a tracked project");
      const params = asRecord(raw);
      const client = deps.attachedClient?.() ?? null;
      if (client) return client.call("projectWatch.select", params);
      return (await resolveProjectLedger()).selectProject(
        params as Parameters<ProjectWatchLedger["selectProject"]>[0],
      );
    });
    ipcMain.handle("settings:project-watch-update-memory", async (event, raw: unknown) => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating tracked project memory");
      const params = asRecord(raw);
      const client = deps.attachedClient?.() ?? null;
      if (client) return client.call("projectWatch.updateMemory", params);
      const projectId = typeof params["projectId"] === "string" ? params["projectId"] : "";
      return (await resolveProjectLedger()).updateMemory({
        ...(params as Omit<Parameters<ProjectWatchLedger["updateMemory"]>[0], "projectId">),
        projectId,
      });
    });
    ipcMain.handle("settings:project-watch-retire-alert", async (event, raw: unknown) => {
      assertSettingsWindow(event);
      assertDataUnlocked("retiring a tracked build alert");
      const params = asRecord(raw);
      const client = deps.attachedClient?.() ?? null;
      if (client) return client.call("projectWatch.retireAlert", params);
      return (await resolveProjectLedger()).retireAlert(
        params as Parameters<ProjectWatchLedger["retireAlert"]>[0],
      );
    });
    ipcMain.handle("settings:project-watch-game-summary", async (event, raw: unknown) => {
      assertSettingsWindow(event);
      assertDataUnlocked("reading tracked project game summary");
      const params = asRecord(raw);
      const client = deps.attachedClient?.() ?? null;
      if (client) return client.call("projectWatch.gameSummary", params);
      const ledger = await resolveProjectLedger();
      if (typeof params["gameActive"] === "boolean") ledger.setGameModeActive(params["gameActive"]);
      return ledger.buildPostGameSummary({
        ...(typeof params["projectId"] === "string" ? { projectId: params["projectId"] } : {}),
        ...(typeof params["markSurfaced"] === "boolean"
          ? { markSurfaced: params["markSurfaced"] }
          : {}),
      });
    });
    ipcMain.handle("settings:project-watch-forget", async (event, raw: unknown) => {
      assertSettingsWindow(event);
      assertDataUnlocked("forgetting a tracked project");
      const params = asRecord(raw);
      const client = deps.attachedClient?.() ?? null;
      if (client) return client.call("projectWatch.forget", params);
      return (await resolveProjectLedger()).forget({
        projectId: typeof params["projectId"] === "string" ? params["projectId"] : "",
        ...(typeof params["targetName"] === "string" ? { targetName: params["targetName"] } : {}),
      });
    });
  }

  return {
    settingsWindow: () => settingsWindow,
    fromSettingsWindow,
    settingsView,
    openSettings,
    registerSettingsIpc,
    exportSupportBundle: exportSupportBundleNow,
    stationUsername: () => stationAccount()?.username ?? null,
    sendDownloadProgress,
    sendCustomBrainDownloadProgress,
    sendWebcamStatus,
    sendNeuralAnimationStatus,
    sendPerchStatus,
    sendSubtitlesStatus,
    sendTacticalStatus,
    sendWindowsAgentStatus,
    sendSyncStatus,
    setWatching,
    setHearingPc,
    setStationOpen,
    rereadStationAccount,
    noteResetAsked,
    describeBraveUse,
    detectFirewall,
    startAtLogin: () => startAtLogin,
    noteStartAtLogin: (on) => {
      startAtLogin = on;
    },
    setHandsAbilities: (abilities) => {
      handsAbilities = abilities;
    },
    setPhoneLink: (on) => {
      phoneLink = on;
    },
    setCanAskPassword: (can) => {
      canAskPassword = can;
    },
    setGameModeYield: (active) => {
      settingsGameModeYield = Boolean(active);
      settingsSurfaceController?.setGameModeYield(settingsGameModeYield);
    },
    notifyHandsOff: (active) => {
      connectorsSyncHandle?.notifyHandsOff(Boolean(active));
    },
    notifyVaultLocked: (locked) => {
      connectorsSyncHandle?.notifyVaultLocked(Boolean(locked));
    },
  };
}
