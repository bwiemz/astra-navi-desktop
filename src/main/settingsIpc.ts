import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { describeSource } from "../core/agenda.ts";
import {
  checkBootstrapStatus,
  runBootstrapTask,
  type BootstrapTask,
} from "../core/bootstrap.ts";
import { gameOnCard as cardGameOnCard } from "../core/cardWatch.ts";
import { daysAboard } from "../core/clock.ts";
import {
  characterFromImportedCard,
  defaultCharacterConfig,
} from "../core/characterLayer.ts";
import { characterFreeTextDefaults, type ConfigStore } from "../core/config.ts";
import { writeFileDurably } from "../core/durableFile.ts";
import { isInside } from "../core/riskRules.ts";
import { TacticalOfficerController } from "../core/tacticalOfficer.ts";
import { generateValveGsiConfig } from "../core/tacticalOfficer/valveGsi.ts";
import { registerTailscaleMeshIpc } from "./tailscaleMeshIpc.ts";
import {
  buildAstraOdrManifest,
  writeOdrManifestDurably,
  type WindowsAgentPlatformController,
} from "../core/windowsAgentPlatform/index.ts";
import {
  createOffTacticalOfficerStatus,
  MIN_TACTICAL_GSI_TOKEN_LENGTH,
  toTacticalOfficerSettingsView,
  type TacticalGsiConfigResult,
  type TacticalOfficerStatus,
} from "../shared/tacticalOfficer.ts";
import {
  createOffWindowsAgentPlatformStatus,
  DEFAULT_ODR_OUTBOUND_SERVER_ID,
  MAX_APPROVED_ODR_CONNECTORS,
  toWindowsAgentPlatformSettingsView,
  type OdrManifestPreviewResult,
  type OdrRegistrationActionResult,
  type WindowsAgentPlatformStatus,
} from "../shared/windowsAgentPlatform.ts";
import {
  detectExistingCiphertextSync,
  KeyUnavailableError,
  type EncryptedStore,
  type KeyringSecretBackend,
} from "../core/encryptedStore.ts";
import type { LocalEngine } from "../core/engine.ts";
import type { EpisodicGraph } from "../core/episodic.ts";
import type { DailyRitualsManager } from "../core/dailyRituals.ts";
import type {
  CloudProfileCardFields,
  CloudProfileCardPreview,
  CloudProfileCardState,
  CloudProfileCardStore,
} from "../core/cloudProfileCard.ts";
import type { CommunityPublisherKeyring } from "../core/communityPublisherKeys.ts";
import {
  COMMUNITY_PUBLISHER_IPC_CHANNELS,
  COMMUNITY_PUBLISHER_RPC_METHODS,
  type CommunityKeyringSummaryView,
  type CommunityPublisherKeyView,
  type DevUnsignedWasmPinView,
} from "../shared/wasmCommunityIpc.ts";
import { runDoctor, type DoctorReport } from "../core/doctorFix.ts";
import type { OpenLoopTracker } from "../core/openLoops.ts";
import { installCommunityAnpack } from "../core/workshopPack.ts";
import {
  NATIVE_VOICE_IPC_CHANNELS,
  type CallHushingState,
  type ExpressiveGpuTtsStatus,
  type MicDevicePreference,
  type MicHotplugState,
} from "../shared/nativeVoiceIpc.ts";
import { benchmarkFirstLaunchHardware } from "../core/hardwareTuner.ts";
import {
  describeHelperModel,
  HELPER_MODEL_KEYS,
  isHelperModelKey,
  type HelperModelKey,
  type HelperModelStatus,
} from "../core/helperModels.ts";
import type { Initiative } from "../core/initiative.ts";
import {
  hasRecoveryEnvelope,
  quarantineLockedDataDir,
  recoverEncryptedStoreAccess,
} from "../core/keyRecovery.ts";
import { ProfileQuiesceError } from "../core/dataDirFreeze.ts";
import { LANGUAGE_CODES, LANGUAGES, type LanguageCode } from "../core/languages.ts";
import type { ListenersRuntimeStatus } from "../core/localApiServer.ts";
import {
  generateListenerToken,
  listenerTokenWeakness,
  MCP_STDIO_IN_DAEMON_ERROR,
  validateListenerBindHost,
} from "../core/listenerSecurity.ts";
import { withoutSecrets, type LocalSecretBackendProbe } from "../core/secrets.ts";
import type {
  ConfirmIncomingResult,
  PairedDeviceInfo,
  PairingCodeInfo,
  PendingOutgoingPairing,
} from "../core/sync/syncPairing.ts";
import { buildMemoryManagerSnapshot, type MemoryManagerSnapshot } from "../core/learned.ts";
import { BRAIN_MODELS, findCatalogEntry, MOE_WORKSTATION_MODELS } from "../core/models.ts";
import {
  MEMORY_KINDS,
  parseReviewDecision,
  type MemoryKind,
  type MemoryStore,
} from "../core/memory.ts";
import type { DreamingReport } from "../core/memoryDreamer.ts";
import { ImportedSkillRecord } from "../core/importedSkillRecord.ts";
import {
  holdImportedPersona,
  runAgentMigration,
  type MigrationImportReport,
  type MigrationSourceKind,
} from "../core/migrationImport.ts";
import { SkillMdLoader, type SkillIndexEntry } from "../core/skillMdLoader.ts";
import {
  CONNECTOR_KINDS,
  CONNECTOR_SCOPE_PROMPTS,
  connectorConfigKey,
  requireSingleConnectorKind,
  type MemoryConnectorManager,
} from "../core/memoryConnectors/index.ts";
import type { McpHub } from "../core/mcpClient.ts";
import type { MissionBoard } from "../core/missionPlan.ts";
import type { NoticeWatch } from "../core/notices.ts";
import type { OfflineState } from "../core/offlineCoordinator.ts";
import { writeExportFile } from "../core/exportFiles.ts";
import {
  dataDir,
  memoryFile,
  modelsDir,
  ordersFile,
  resolveBundledRoot,
  stationDir,
  supportBundlesDir,
  workspaceDir,
} from "../core/paths.ts";
import {
  classifyInferenceEndpoint,
  describeInferenceLocality,
  probeOpenAiModels,
  type OpenAiProbeResult,
} from "../core/openaiBackend.ts";
import { importPersonaCardFile, sanitizePersonaText } from "../core/personaCard.ts";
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
import { buildPairingUri, encodeQrMatrix, type QrMatrix } from "../core/qrCode.ts";
import type { Reach } from "../core/reach.ts";
import type { Recall } from "../core/recall.ts";
import { auditSecurityRules } from "../core/ruleAudit.ts";
import type { SearchBudget } from "../core/searchBudget.ts";
import type { SelfCheckResult } from "../core/selfCheck.ts";
import { excerpt, type StandingOrder } from "../core/standingOrders.ts";
import { StationAccount, whyNotThese } from "../core/stationAccount.ts";
import type { CustomBrainModelManager } from "../core/customBrainModel.ts";
import type { ResourceGovernor } from "../core/resourceGovernor.ts";
import {
  buildRedactedSupportBundle,
  collectConfigRedactionLists,
  formatSupportBundleJson,
  type ConfigRedactionSource,
} from "../core/supportBundle.ts";
import {
  classifyEndpointLocality,
  CUSTOM_BRAIN_IPC_CHANNELS,
  CUSTOM_BRAIN_RPC_METHODS,
  isSafeEnvVarName,
  isVramBudgetProfileSetting,
  type CustomBrainBindEndpointRequest,
  type CustomBrainBindEndpointResponse,
  type CustomBrainBindLocalRequest,
  type CustomBrainBindLocalResponse,
  type CustomBrainDownloadProgressView,
  type CustomBrainImportHfRequest,
  type CustomBrainImportHfResponse,
  type CustomBrainInspectHfRequest,
  type CustomBrainInspectHfResponse,
  type CustomBrainIpcEnvelope,
  type CustomBrainListResponse,
  type CustomBrainRemoveRequest,
  type CustomBrainRemoveResponse,
  type CustomBrainRpcMap,
  type CustomBrainRpcMethod,
  type CustomBrainSetActiveRequest,
  type CustomBrainSetActiveResponse,
  type HardwareRecommendProfileRequest,
  type HardwareRecommendProfileResponse,
} from "../shared/customBrainIpc.ts";
import { forShow, type ShownTrace, type TraceKeeper } from "../core/trace.ts";
import { hardwareProfileFile } from "../core/transientDirs.ts";
import { checkGithubReleaseUpdate, type UpdateCheckResult } from "../core/updateCheck.ts";
import { attachNavigationGuards, buildHardenedWebPreferences } from "./windowSecurity.ts";
import { wakeAliasWarnings } from "../core/wakeName.ts";
import { windowsSystemProgram } from "../core/windowsPrograms.ts";
import type { ConversationArchive } from "../core/archive.ts";
import {
  detectDistributionChannel,
  resolveEdition,
  shouldCheckGithubUpdates,
} from "../shared/edition.ts";
import type {
  BootstrapStatusView,
  CommunityAnpackInstallView,
  ConnectorIngestResult,
  ConnectorScopePrompt,
  ConnectorStatusView,
  DailyRitualsSettingsPatch,
  DailyRitualsStatusView,
  DiskSpaceCheckView,
  DreamingStatusView,
  EncryptionRecoveryStatusView,
  HardwareRecommendationView,
  ListenerTargetId,
  ModelDownloadStatusView,
  OfflineSettingsView,
  PolicyAuditSummaryView,
  ProfileBackupActionResult,
  ProfileRestoreActionResult,
  SettingsPatch,
  SettingsView,
  SupportBundleResultView,
  SyncRunResultView,
  SyncSettingsSummaryView,
} from "../shared/settings.ts";
import type {
  LiveSubtitlesStatus,
  PerchStatus,
  WebcamPresenceStatus,
} from "../shared/ipc.ts";
import {
  DEFAULT_LIVE_SUBTITLES_OFF_DETAIL,
  DEFAULT_LIVE_SUBTITLES_STATUS,
} from "../shared/liveSubtitles.ts";
import { DEFAULT_PERCH_OFF_DETAIL } from "../shared/windowPerching.ts";
import { setStartAtLogin } from "./loginStart.ts";
import { buildMcpServerViews } from "./mcpIpc.ts";
import {
  AcknowledgeRecoveryKeySchema,
  EnableConnectorIpcSchema,
  ListenerTargetSchema,
  MigrationIpcSchema,
  ProfileBackupPassphraseSchema,
  QuarantineLockedDataSchema,
  RecoverEncryptionSchema,
  RecoveryPassphraseSchema,
  SettingsPatchSchema,
  StationAccountSchema,
  SyncPairIncomingConfirmSchema,
  SyncPairIncomingRejectSchema,
  SyncPairJoinCancelSchema,
  SyncPairJoinConfirmSchema,
  SyncPairJoinStartSchema,
  SyncUnpairPeerSchema,
} from "./settingsSchema.ts";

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
  applyHotkeys?(): { failed: string[] };
  applyStageOptions?(): void;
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
  onDreamingChanged?(): void;
  runDreamingNow?(): Promise<DreamingReport>;
  offlineState?(): OfflineState | null;
  onOfflineChanged?(): void;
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
  openLoops?(): OpenLoopTracker | null;
  cloudProfileCard?(): CloudProfileCardStore | null;
  communityKeyStore?(): CommunityPublisherKeyring | null;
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
 * Resolves the API key to send for `settings:test-inference`: uses the typed key if given,
 * and ONLY reuses the saved key when the probed URL shares the exact same `origin`
 * (`scheme + host + port`) as the saved inference server URL.
 */
export function resolveProbeApiKey(
  targetBaseUrl: string,
  typedKey: string,
  savedBaseUrl: string,
  savedApiKey: string,
): string {
  const cleanTyped = typedKey.trim();
  if (cleanTyped) return cleanTyped;
  if (!savedApiKey.trim()) return "";
  try {
    const targetOrigin = new URL(targetBaseUrl.trim()).origin;
    const savedOrigin = new URL(savedBaseUrl.trim()).origin;
    return targetOrigin === savedOrigin ? savedApiKey : "";
  } catch {
    return "";
  }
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
}

export function createSettingsController(deps: SettingsIpcDeps): SettingsController {
  const { config } = deps;
  const gameOnCard = (): Promise<string | null> =>
    deps.detectGameOnCard ? deps.detectGameOnCard() : cardGameOnCard();
  let settingsWindow: BrowserWindow | null = null;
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
      speed: voice.speed,
      speak: voice.speak,
      alwaysListening: voice.alwaysListening,
      needsName: voice.needsName,
      otherNames: voice.otherNames,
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
          baseUrl: inf.baseUrl,
          model: inf.model,
          hasApiKey: inf.apiKey.trim().length > 0,
          scope: loc.scope,
          host: loc.host,
          leavesMachine: loc.leavesMachine,
          label: loc.label,
        };
      })(),
      canAskPassword,
      onboardingComplete: config.value.onboardingComplete,
      advancedSettings: config.value.advancedSettings,
      windowMode: config.value.windowMode,
      lowPowerStage: config.value.lowPowerStage,
      webcamPresence: config.value.webcamPresence,
      hologramMode: config.value.hologramMode,
      windowPerching: config.value.windowPerching,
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
    await config.update({ hearing: { pcAudio: on } });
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
      ...(patch.webcamPresence !== undefined ? { webcamPresence: patch.webcamPresence } : {}),
      ...(patch.hologramMode !== undefined ? { hologramMode: patch.hologramMode } : {}),
      ...(patch.windowPerching !== undefined ? { windowPerching: patch.windowPerching } : {}),
      ...(patch.liveSubtitles !== undefined
        ? {
            liveSubtitles: {
              ...config.value.liveSubtitles,
              ...patch.liveSubtitles,
            },
          }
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
    if (patch.speed !== undefined) await deps.createVoice();
    if (patch.handsOff !== undefined) await deps.setHandsOff(patch.handsOff);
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
      patch.webcamPresence !== undefined ||
      patch.hologramMode !== undefined ||
      patch.windowPerching !== undefined
    ) {
      deps.applyStageOptions?.();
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
      width: 760,
      height: 800,
      minWidth: 380,
      minHeight: 420,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: "#59c8f5",
      title: "Astra Navi Desktop settings",
      webPreferences: buildHardenedWebPreferences({
        preload: join(import.meta.dirname, "../preload/settings.cjs"),
        isPackaged: app.isPackaged,
      }),
    });
    settingsWindow = window;
    window.removeMenu();
    window.once("ready-to-show", () => window.show());
    window.on("closed", () => {
      if (settingsWindow === window) settingsWindow = null;
    });
    // The page is the app's own and goes nowhere else.
    attachNavigationGuards(window.webContents, { kind: "deny-all" });
    void window.loadURL(`${deps.appOrigin}/settings.html`);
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
    const [selfRes, hwRes, bootRes] = await Promise.allSettled([
      deps.runSelfCheck ? deps.runSelfCheck() : Promise.resolve(null),
      probeHardwareView(false),
      checkBootstrapStatus(),
    ]);

    const redaction = collectConfigRedactionLists(
      {
        ...config.value,
        ...(deps.redactionConfigExtras?.() ?? {}),
      },
      {
        stationUsername: stationAccount()?.username ?? null,
      },
    );

    const enabledTier10Flags = Object.entries(config.value.tier10)
      .filter(([, enabled]) => enabled)
      .map(([key]) => key);

    const bundle = buildRedactedSupportBundle({
      appVersion: app.getVersion(),
      edition: resolveEdition(),
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.versions.node,
      electronVersion: process.versions.electron,
      desktopSessionNotice: deps.desktopSessionNotice?.() ?? null,
      selfCheck: selfRes.status === "fulfilled" ? selfRes.value : null,
      hardware: hwRes.status === "fulfilled" ? hwRes.value : null,
      bootstrapStatus: bootRes.status === "fulfilled" ? bootRes.value : null,
      recentErrors: deps.recentErrors?.() ?? [],
      settingsSummary: {
        brain: config.value.brain,
        language: config.value.language,
        voiceEngine: config.value.voice.engine,
        speak: config.value.voice.speak,
        handsOff: config.value.handsOff,
        lookWithoutAsking: config.value.sight.withoutAsking,
        yieldToGames: config.value.yieldToGames,
        quietInGames: config.value.quietInGames,
        fittingTools: config.value.fittingTools,
        keepTraces: config.value.keepTraces,
        advancedSettings: config.value.advancedSettings,
        stationOpen: config.value.devices.station,
        enabledTier10Flags,
      },
      credentialLiterals: redaction.credentials,
      mcpEnvLiterals: redaction.mcpCredentials,
      extraSecretLiterals: redaction.identifiers,
      ...(deps.communityKeyStore?.()
        ? { communityKeys: deps.communityKeyStore() ?? undefined }
        : {}),
    });

    const json = formatSupportBundleJson(bundle);
    // Readable on purpose, so in her exports folder: never in the data folder.
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filePath = join(supportBundlesDir(), `astra-navi-support-${stamp}.json`);
    await writeExportFile(filePath, json, { dataDir: dataDir() });
    try {
      shell.showItemInFolder(filePath);
    } catch {
      // Headless / sandboxed environments may lack a file manager portal.
    }
    return {
      path: filePath,
      bytes: Buffer.byteLength(json, "utf8"),
      redactions: bundle.redactionsApplied,
    };
  }

  function registerSettingsIpc(): void {
    ipcMain.handle("settings:load", async (event): Promise<SettingsView> => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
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
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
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
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      await deps.forgetConversations();
      return settingsView();
    });
    ipcMain.handle("settings:traces", (event): ShownTrace[] => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      return forShow(deps.traces.list());
    });
    ipcMain.handle(
      "settings:pair-device",
      (
        event,
      ): { code: string; expiresAt: number; pairingUri: string; qrMatrix: QrMatrix } => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const station = deps.reach()?.station;
        if (!station?.running) throw new Error("Switch the station on first.");
        const pairing = station.beginPairing();
        const address =
          station.addresses()[0] ?? `https://127.0.0.1:${config.value.devices.stationPort}`;
        const fingerprint = station.fingerprint() ?? "";
        const pairingUri = buildPairingUri({
          address,
          fingerprint,
          code: pairing.code,
        });
        return {
          ...pairing,
          pairingUri,
          qrMatrix: encodeQrMatrix(pairingUri),
        };
      },
    );
    ipcMain.handle(
      "settings:pin-mission",
      async (event, id: unknown): Promise<SettingsView> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const board = deps.board?.();
        if (!board) return settingsView();
        if (id === null) {
          await board.unpinFromDevices();
        } else if (typeof id === "string" && /^m-[a-f0-9]{6}$/.test(id.trim())) {
          await board.pinToDevices(id.trim());
        } else {
          throw new Error("Give a valid mission id to pin.");
        }
        return settingsView();
      },
    );
    ipcMain.handle("settings:forget-device", async (event, id: unknown): Promise<SettingsView> => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      if (typeof id === "string") await deps.reach()?.station?.forget(id.slice(0, 80));
      return settingsView();
    });
    ipcMain.handle(
      "settings:set-station-account",
      async (
        event,
        given: unknown,
      ): Promise<{ ok: true; view: SettingsView } | { ok: false; why: string }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const parsed = StationAccountSchema.safeParse(given);
        if (!parsed.success) return { ok: false, why: "That name or password is too long." };
        const username = parsed.data.username.trim();
        const { password } = parsed.data;
        const problem = whyNotThese(username, password);
        if (problem) return { ok: false, why: problem };
        try {
          // Through the open station when there is one, so that everyone is signed out
          // there and then; otherwise straight into its folder, which it reads on opening.
          const station = deps.reach()?.station;
          if (station) await station.setAccount(username, password);
          else {
            await rereadStationAccount();
            if (!stationAccountAtRest) {
              return {
                ok: false,
                why: "Her data is locked, so the name and password cannot be saved yet.",
              };
            }
            await stationAccountAtRest.set(username, password);
          }
          await rereadStationAccount();
        } catch (error) {
          // Never the password: only what the account itself said was wrong, or that it failed.
          const why = error instanceof Error ? error.message : "";
          return {
            ok: false,
            why: why && !why.includes(password) ? why : "The name and password could not be saved.",
          };
        }
        resetAsked = null;
        return { ok: true, view: settingsView() };
      },
    );
    ipcMain.handle("settings:dismiss-reset", (event): SettingsView => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      resetAsked = null;
      return settingsView();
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
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        return probeHardwareView(force === true);
      },
    );
    ipcMain.handle(
      "settings:preview-voice",
      async (event, name: unknown): Promise<string | null> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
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
    ipcMain.handle(
      "settings:download-brain",
      async (event, tier: unknown): Promise<SettingsView> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        if (
          typeof tier !== "string" ||
          (tier !== "auto" && !Object.hasOwn(BRAIN_MODELS, tier) && findCatalogEntry(tier) === null)
        ) {
          throw new Error("Choose a valid brain tier.");
        }
        deps.chooseBrain(tier);
        await config.update({ brain: tier });
        void deps
          .engine()
          ?.startBackgroundDownload(tier)
          .then(sendDownloadProgress)
          .catch(() => undefined);
        return settingsView();
      },
    );
    ipcMain.handle(
      "settings:allow-helper-model",
      async (event, key: unknown): Promise<SettingsView> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        if (!isHelperModelKey(key)) throw new Error("That is not one of the helper models.");
        if (deps.allowHelperModel) {
          await deps.allowHelperModel(key);
        } else {
          // Nothing here can fetch it: the yes is kept, and it is fetched when next needed.
          await config.update({
            helperModels: { ...config.value.helperModels, [key]: true },
          });
        }
        return settingsView();
      },
    );
    ipcMain.handle("settings:allow-recall-model", async (event): Promise<SettingsView> => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      if (!deps.allowRecallModel) throw new Error("The recall model cannot be fetched from here.");
      await deps.allowRecallModel();
      return settingsView();
    });
    ipcMain.handle(
      "settings:disk-space",
      async (event, tier: unknown): Promise<DiskSpaceCheckView> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const chosenTier = typeof tier === "string" ? tier : config.value.brain;
        const engine = deps.engine();
        if (!engine) {
          return {
            availableBytes: 0,
            requiredBytes: 0,
            enough: true,
            label: chosenTier,
            alreadyDownloaded: false,
          };
        }
        return engine.checkDiskSpaceFor(chosenTier);
      },
    );
    ipcMain.handle("settings:download-status", (event): ModelDownloadStatusView => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      return (
        deps.engine()?.downloadState() ?? {
          state: "idle",
          tier: config.value.brain,
          label: config.value.brain,
          received: 0,
          total: 0,
          bytesPerSec: 0,
          etaSeconds: null,
          freeDiskBytes: null,
          requiredBytes: 0,
          error: null,
        }
      );
    });
    ipcMain.handle("settings:download-pause", (event): ModelDownloadStatusView => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      const st = deps.engine()?.pauseDownload() ?? {
        state: "idle",
        tier: config.value.brain,
        label: config.value.brain,
        received: 0,
        total: 0,
        bytesPerSec: 0,
        etaSeconds: null,
        freeDiskBytes: null,
        requiredBytes: 0,
        error: null,
      };
      sendDownloadProgress(st);
      return st;
    });
    ipcMain.handle("settings:download-resume", async (event): Promise<ModelDownloadStatusView> => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      const engine = deps.engine();
      if (!engine) {
        return {
          state: "idle",
          tier: config.value.brain,
          label: config.value.brain,
          received: 0,
          total: 0,
          bytesPerSec: 0,
          etaSeconds: null,
          freeDiskBytes: null,
          requiredBytes: 0,
          error: null,
        };
      }
      const st = await engine.resumeDownload();
      sendDownloadProgress(st);
      return st;
    });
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
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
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
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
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
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        return exportSupportBundleNow();
      },
    );
    ipcMain.handle("settings:check-updates", async (event): Promise<UpdateCheckResult> => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      return checkGithubReleaseUpdate({ currentVersion: app.getVersion() });
    });
    ipcMain.handle("settings:clear-safe-mode", async (event): Promise<SettingsView> => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      await deps.clearSafeMode?.();
      return settingsView();
    });
    ipcMain.handle(
      "settings:import-persona-card",
      async (
        event,
      ): Promise<
        { ok: true; canceled: false; view: SettingsView; name: string } | { ok: false; canceled: boolean; error?: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const owner = settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow : undefined;
        const openOptions: Electron.OpenDialogOptions = {
          title: "Import Persona Card (.json or .png)",
          properties: ["openFile"],
          filters: [
            { name: "Persona Card (.json, .png)", extensions: ["json", "png"] },
          ],
        };
        const picked = owner
          ? await dialog.showOpenDialog(owner, openOptions)
          : await dialog.showOpenDialog(openOptions);
        const filePath = picked.filePaths[0];
        if (picked.canceled || !filePath) return { ok: false, canceled: true };
        try {
          const card = await importPersonaCardFile(filePath);
          const next = characterFromImportedCard(card, config.value.character.userAddress);
          await config.update({ character: next });
          deps.onCharacterChanged?.();
          return { ok: true, canceled: false, view: settingsView(), name: card.displayName };
        } catch (error) {
          return {
            ok: false,
            canceled: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    ipcMain.handle(
      "settings:load-character-bundle",
      async (
        event,
      ): Promise<
        { ok: true; canceled: false; view: SettingsView; name: string } | { ok: false; canceled: boolean; error?: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        if (!deps.loadCharacterBundle) {
          return { ok: false, canceled: false, error: "Character bundle loader is not available." };
        }
        const owner = settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow : undefined;
        const openOptions: Electron.OpenDialogOptions = {
          title: "Load Character Bundle (.bundle)",
          properties: ["openFile"],
          filters: [{ name: "Astra Character Bundle (.bundle)", extensions: ["bundle"] }],
        };
        const picked = owner
          ? await dialog.showOpenDialog(owner, openOptions)
          : await dialog.showOpenDialog(openOptions);
        const filePath = picked.filePaths[0];
        if (picked.canceled || !filePath) return { ok: false, canceled: true };
        try {
          const loaded = await deps.loadCharacterBundle(filePath);
          return { ok: true, canceled: false, view: settingsView(), name: loaded.name };
        } catch (error) {
          return {
            ok: false,
            canceled: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    ipcMain.handle("settings:reset-character", async (event): Promise<SettingsView> => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      const hadBundle = Boolean(config.value.characterBundle);
      await config.update({
        character: defaultCharacterConfig(),
        characterBundle: null,
      });
      if (hadBundle) await deps.onCharacterReset?.();
      deps.onCharacterChanged?.();
      return settingsView();
    });
    ipcMain.handle(
      "settings:download-mmproj",
      async (
        event,
      ): Promise<
        { ok: true; view: SettingsView; path: string } | { ok: false; view: SettingsView; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const sidecar = deps.visionSidecar?.();
        if (!sidecar) {
          return { ok: false, view: settingsView(), error: "Vision sidecar is not initialized." };
        }
        try {
          const res = await sidecar.ensureMmprojDownloaded();
          if (!res.ok) {
            return { ok: false, view: settingsView(), error: res.reason };
          }
          return { ok: true, view: settingsView(), path: res.path };
        } catch (error) {
          return {
            ok: false,
            view: settingsView(),
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    const memorySnapshotNow = (): MemoryManagerSnapshot => {
      const store = deps.memoryStore();
      // Set-aside notes are listed with when they go (excluded ones are left out by the store).
      const setAside = (store?.setAsideNotes() ?? []).flatMap((memory) => {
        const keptUntil = store?.setAsideUntil(memory) ?? null;
        return keptUntil ? [{ memory, keptUntil }] : [];
      });
      return buildMemoryManagerSnapshot(store?.all() ?? [], memoryFile(), setAside);
    };
    /** Forgets set-aside notes whose keeping time is over before they could be shown. */
    const purgeSetAside = async (): Promise<void> => {
      const purged = (await deps.memoryStore()?.purgeExpiredSetAside()) ?? [];
      if (purged.length > 0) {
        deps.recall?.()?.drop(purged);
        deps.onMemoryChanged?.();
      }
    };
    const validKind = (value: unknown): value is MemoryKind =>
      typeof value === "string" && (MEMORY_KINDS as readonly string[]).includes(value);

    ipcMain.handle("settings:memory-list", async (event): Promise<MemoryManagerSnapshot> => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      // A purge that cannot write now (the notes file unwritable) is tried again on the next
      // list, dreaming tick or hourly check; the notes are still shown, and an expired note is
      // left out of the list either way.
      await purgeSetAside().catch(() => undefined);
      return memorySnapshotNow();
    });
    ipcMain.handle(
      "settings:memory-add",
      async (
        event,
        raw: unknown,
      ): Promise<
        { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const store = deps.memoryStore();
        if (!store) return { ok: false, error: "Memory store is not initialized." };
        const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
        const kind = validKind(rec["kind"]) ? rec["kind"] : "fact";
        const text = typeof rec["text"] === "string" ? rec["text"].trim() : "";
        const pinned = rec["pinned"] === true;
        if (!text) return { ok: false, error: "Type a note before adding it." };
        try {
          await store.save({
            kind,
            text,
            pinned,
            source: "user-edited",
            reason: "Added directly by you in Settings → Memory.",
          });
          deps.onMemoryChanged?.();
          return { ok: true, snapshot: memorySnapshotNow(), view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );
    ipcMain.handle(
      "settings:memory-update",
      async (
        event,
        raw: unknown,
      ): Promise<
        { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const store = deps.memoryStore();
        if (!store) return { ok: false, error: "Memory store is not initialized." };
        const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
        const id = typeof rec["id"] === "string" ? rec["id"].trim() : "";
        const text = typeof rec["text"] === "string" ? rec["text"].trim() : "";
        const kind = validKind(rec["kind"]) ? rec["kind"] : undefined;
        const points = Array.isArray(rec["points"])
          ? rec["points"].filter((item): item is string => typeof item === "string")
          : undefined;
        if (!id || !text) return { ok: false, error: "Memory ID and corrected text are required." };
        try {
          const updated = await store.update(id, text, { kind, points });
          if (!updated) return { ok: false, error: `No memory found with ID "${id}".` };
          deps.onMemoryChanged?.();
          return { ok: true, snapshot: memorySnapshotNow(), view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );
    ipcMain.handle(
      "settings:memory-pin",
      async (
        event,
        raw: unknown,
      ): Promise<
        { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const store = deps.memoryStore();
        if (!store) return { ok: false, error: "Memory store is not initialized." };
        const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
        const id = typeof rec["id"] === "string" ? rec["id"].trim() : "";
        const pinned = rec["pinned"] === true;
        if (!id) return { ok: false, error: "Memory ID is required." };
        const updated = await store.pin(id, pinned);
        if (!updated) return { ok: false, error: `No memory found with ID "${id}".` };
        deps.onMemoryChanged?.();
        return { ok: true, snapshot: memorySnapshotNow(), view: settingsView() };
      },
    );
    ipcMain.handle(
      "settings:memory-forget",
      async (
        event,
        id: unknown,
      ): Promise<
        { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const store = deps.memoryStore();
        if (!store) return { ok: false, error: "Memory store is not initialized." };
        if (typeof id !== "string" || !id.trim()) return { ok: false, error: "Memory ID is required." };
        const removed = await store.forget(id.trim());
        if (!removed) return { ok: false, error: `No memory found with ID "${id}".` };
        deps.onMemoryChanged?.();
        return { ok: true, snapshot: memorySnapshotNow(), view: settingsView() };
      },
    );
    // Settles a note marked "needs your review": keep it (the others are set aside), keep
    // both (not asked again unless one is edited), or edit it.
    ipcMain.handle(
      "settings:memory-resolve-review",
      async (
        event,
        raw: unknown,
      ): Promise<
        | { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView }
        | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const store = deps.memoryStore();
        if (!store) return { ok: false, error: "Memory store is not initialized." };
        const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
        const id = typeof rec["id"] === "string" ? rec["id"].trim() : "";
        if (!id) return { ok: false, error: "Memory ID is required." };
        const decision = parseReviewDecision(rec);
        if (typeof decision === "string") return { ok: false, error: decision };
        const existing = store.get(id);
        if (!existing || store.getExclusionPolicy()?.isMemoryExcluded(existing)) {
          return { ok: false, error: `"${id}" is not waiting for review.` };
        }
        try {
          const { resolved, setAside } = await store.resolveReview(id, decision);
          if (!resolved) return { ok: false, error: `"${id}" is not waiting for review.` };
          if (setAside.length > 0) deps.recall?.()?.drop(setAside);
          deps.onMemoryChanged?.();
          return { ok: true, snapshot: memorySnapshotNow(), view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );
    // Brings a note dreaming (or a "keep") set aside back as it was; the next dreaming pass
    // leaves it and the note that replaced it both standing.
    ipcMain.handle(
      "settings:memory-restore-set-aside",
      async (
        event,
        id: unknown,
      ): Promise<
        | { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView }
        | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const store = deps.memoryStore();
        if (!store) return { ok: false, error: "Memory store is not initialized." };
        if (typeof id !== "string" || !id.trim()) {
          return { ok: false, error: "Memory ID is required." };
        }
        const clean = id.trim();
        try {
          await purgeSetAside();
          // Only a note the list can show is restored: an excluded one stays out of sight.
          const listed = store.setAsideNotes().some((memory) => memory.id === clean);
          const { restored } = listed ? await store.restoreSetAside(clean) : { restored: false };
          if (!restored) {
            return { ok: false, error: `"${clean}" is not set aside any more.` };
          }
          deps.onMemoryChanged?.();
          return { ok: true, snapshot: memorySnapshotNow(), view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );
    ipcMain.handle(
      "settings:test-inference",
      async (event, raw: unknown): Promise<OpenAiProbeResult> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
        const baseUrl =
          typeof rec["baseUrl"] === "string"
            ? rec["baseUrl"].trim()
            : config.value.inference.baseUrl;
        const typedKey = typeof rec["apiKey"] === "string" ? rec["apiKey"].trim() : "";
        const apiKey = resolveProbeApiKey(
          baseUrl,
          typedKey,
          config.value.inference.baseUrl,
          config.value.inference.apiKey,
        );
        return probeOpenAiModels(
          { baseUrl, apiKey },
          deps.probeFetch ? { fetchImpl: deps.probeFetch } : {},
        );
      },
    );
    ipcMain.handle(
      "settings:export-profile",
      async (event, raw: unknown): Promise<ProfileBackupActionResult> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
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
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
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
    ipcMain.handle(
      "settings:encryption-status",
      (event): EncryptionRecoveryStatusView => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        return encryptionStatusNow();
      },
    );
    ipcMain.handle(
      "settings:retry-keyring-unlock",
      async (
        event,
      ): Promise<
        | { ok: true; status: EncryptionRecoveryStatusView }
        | { ok: false; error: string; status: EncryptionRecoveryStatusView }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        if (!deps.retryUnlockEncryption) {
          const st = encryptionStatusNow();
          return st.available
            ? { ok: true, status: st }
            : { ok: false, error: st.message ?? "Encryption store is locked.", status: st };
        }
        const res = await deps.retryUnlockEncryption();
        const st = encryptionStatusNow();
        if (res.ok) {
          setTimeout(() => deps.relaunchAfterRestore?.(), 250);
          return { ok: true, status: st };
        }
        return { ok: false, error: res.error, status: st };
      },
    );
    ipcMain.handle(
      "settings:recover-encryption",
      async (
        event,
        raw: unknown,
      ): Promise<
        | {
            ok: true;
            method: "recovery-key" | "recovery-envelope" | "passphrase";
            reboundToKeyring: boolean;
            passphraseSet?: boolean;
            status: EncryptionRecoveryStatusView;
            setAside?: { name: string; why: string }[];
          }
        | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const parsed = RecoverEncryptionSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            ok: false,
            error: parsed.error.issues[0]?.message ?? "Provide a recovery key or recovery passphrase.",
          };
        }
        const wasLocked = Boolean(deps.encryptionLockState?.()?.locked);
        // Only while her data is locked, when nothing of hers is running. Unlocked, a recovery
        // could move the files to another key under a daemon still sealing with the old one.
        if (!wasLocked) {
          return {
            ok: false,
            error: "Encrypted storage is already unlocked; there is nothing to recover.",
          };
        }
        try {
          if (deps.recoverEncryptionAccess) {
            const res = await deps.recoverEncryptionAccess(parsed.data);
            if (!res.ok) return res;
            if (wasLocked) {
              setTimeout(() => deps.relaunchAfterRestore?.(), 250);
            }
            return {
              ok: true,
              method: res.method,
              reboundToKeyring: res.reboundToKeyring,
              passphraseSet: res.passphraseSet === true,
              status: encryptionStatusNow(),
              ...(res.setAside ? { setAside: res.setAside } : {}),
            };
          }
          const targetDir = deps.encryptionLockState?.()?.dataDir || dataDir();
          const keyringCtx = deps.recoveryTargetKeyring?.();
          const recovered = await recoverEncryptedStoreAccess({
            dataDir: targetDir,
            recoveryKey: parsed.data.recoveryKey,
            recoveryPassphrase: parsed.data.recoveryPassphrase,
            ...(parsed.data.newPassphrase ? { newPassphrase: parsed.data.newPassphrase } : {}),
            keyring: keyringCtx?.keyring,
            secretBackend: keyringCtx?.secretBackend,
          });
          if (wasLocked) {
            setTimeout(() => deps.relaunchAfterRestore?.(), 250);
          }
          return {
            ok: true,
            method: recovered.method,
            reboundToKeyring: recovered.reboundToKeyring,
            passphraseSet: recovered.passphraseSet,
            status: encryptionStatusNow(),
            ...(recovered.setAside ? { setAside: recovered.setAside } : {}),
          };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    ipcMain.handle(
      "settings:quarantine-locked-data",
      async (
        event,
        raw: unknown,
      ): Promise<
        | { ok: true; quarantineDir: string | null; movedFiles: string[] }
        | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const parsed = QuarantineLockedDataSchema.safeParse(raw);
        if (!parsed.success || parsed.data.confirmText.trim() !== "RESET") {
          return {
            ok: false,
            error: 'Type "RESET" exactly to confirm moving locked encrypted files into quarantined-locked/.',
          };
        }
        // Only while her data is locked, when nothing of hers is running. Unlocked, this would
        // move her files away under a running daemon, which would then write new ones.
        if (!deps.encryptionLockState?.()?.locked) {
          return {
            ok: false,
            error: "Encrypted storage is unlocked; there are no locked files to move.",
          };
        }
        try {
          if (deps.quarantineLockedData) {
            const res = await deps.quarantineLockedData(parsed.data.confirmText.trim());
            if (!res.ok) return res;
            setTimeout(() => deps.relaunchAfterRestore?.(), 250);
            return res;
          }
          const targetDir = deps.encryptionLockState?.()?.dataDir || dataDir();
          const res = await quarantineLockedDataDir(targetDir, { confirmQuarantine: true });
          setTimeout(() => deps.relaunchAfterRestore?.(), 250);
          return { ok: true, quarantineDir: res.quarantineDir, movedFiles: res.movedFiles };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    ipcMain.handle(
      "settings:reveal-recovery-key",
      (event): { ok: true; recoveryKey: string } | { ok: false; error: string } => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        if (deps.encryptionLockState?.()?.locked) {
          return { ok: false, error: "Encrypted storage is currently locked." };
        }
        const enc = deps.encryptedStore?.() ?? null;
        if (!enc) {
          return { ok: false, error: "Encrypted store is not initialized." };
        }
        try {
          // "Make a New Recovery Key": replaces the recovery slot's key (the old one stops
          // working) and stays pending until confirmed. Never the raw data key, so there is
          // one kind of recovery key in every mode.
          return { ok: true, recoveryKey: enc.createNewRecoveryKey() };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    ipcMain.handle(
      "settings:take-pending-recovery-key",
      (event): { ok: true; recoveryKey: string } | { ok: false; error: string } => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        if (deps.encryptionLockState?.()?.locked) {
          return { ok: false, error: "Encrypted storage is currently locked." };
        }
        const enc = deps.encryptedStore?.() ?? null;
        if (!enc) {
          return { ok: false, error: "Encrypted store is not initialized." };
        }
        try {
          const recoveryKey = enc.takePendingRecoveryKey();
          return recoveryKey === null
            ? { ok: false, error: "The recovery key was already saved." }
            : { ok: true, recoveryKey };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    ipcMain.handle(
      "settings:acknowledge-recovery-key",
      (
        event,
        raw: unknown,
      ): { ok: true; status: EncryptionRecoveryStatusView } | { ok: false; error: string } => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const parsed = AcknowledgeRecoveryKeySchema.safeParse(raw);
        if (!parsed.success) {
          return { ok: false, error: "Missing recovery key." };
        }
        const enc = deps.encryptedStore?.() ?? null;
        if (!enc) {
          return { ok: false, error: "Encrypted store is not initialized." };
        }
        try {
          return enc.acknowledgeRecoveryKey(parsed.data.recoveryKey)
            ? { ok: true, status: encryptionStatusNow() }
            : { ok: false, error: "That recovery key does not match this data." };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    ipcMain.handle(
      "settings:set-recovery-passphrase",
      async (
        event,
        raw: unknown,
      ): Promise<
        { ok: true; status: EncryptionRecoveryStatusView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        if (deps.encryptionLockState?.()?.locked) {
          return { ok: false, error: "Encrypted storage is currently locked." };
        }
        const parsed = RecoveryPassphraseSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            ok: false,
            error:
              parsed.error.issues[0]?.message ??
              "Recovery passphrase cannot be empty or whitespace-only.",
          };
        }
        const enc = deps.encryptedStore?.() ?? null;
        if (!enc) {
          return { ok: false, error: "Encrypted store is not initialized." };
        }
        try {
          await enc.createRecoveryEnvelope(parsed.data.passphrase);
          return { ok: true, status: encryptionStatusNow() };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    ipcMain.handle(
      "settings:generate-listener-token",
      async (
        event,
        rawTarget: unknown,
      ): Promise<{ ok: true; token: string; view: SettingsView } | { ok: false; error: string }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const parsed = ListenerTargetSchema.safeParse(rawTarget);
        if (!parsed.success) {
          return { ok: false, error: "Invalid listener target." };
        }
        const target: ListenerTargetId = parsed.data;
        const token = generateListenerToken();
        const cur = config.value.listeners;
        const updatedListeners =
          target === "localApi"
            ? { ...cur, localApi: { ...cur.localApi, bearerToken: token } }
            : target === "mcpServer"
              ? { ...cur, mcpServer: { ...cur.mcpServer, bearerToken: token } }
              : target === "a2a"
                ? { ...cur, a2a: { ...cur.a2a, bearerToken: token } }
                : { ...cur, wyoming: { ...cur.wyoming, authToken: token } };
        await config.update({ listeners: updatedListeners });
        try {
          await deps.onListenersChanged?.();
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
        return { ok: true, token, view: settingsView() };
      },
    );
    ipcMain.handle(
      "settings:clear-listener-token",
      async (event, rawTarget: unknown): Promise<SettingsView> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const parsed = ListenerTargetSchema.safeParse(rawTarget);
        if (!parsed.success) {
          throw new Error("Invalid listener target.");
        }
        const target: ListenerTargetId = parsed.data;
        const cur = config.value.listeners;
        const updatedListeners =
          target === "localApi"
            ? { ...cur, localApi: { ...cur.localApi, enabled: false, bearerToken: "" } }
            : target === "mcpServer"
              ? { ...cur, mcpServer: { ...cur.mcpServer, enabled: false, bearerToken: "" } }
              : target === "a2a"
                ? { ...cur, a2a: { ...cur.a2a, enabled: false, bearerToken: "" } }
                : { ...cur, wyoming: { ...cur.wyoming, enabled: false, authToken: "" } };
        await config.update({ listeners: updatedListeners });
        await deps.onListenersChanged?.().catch(() => undefined);
        return settingsView();
      },
    );
    ipcMain.handle("settings:list-connectors", async (event): Promise<ConnectorStatusView[]> => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      return connectorsViewNow();
    });
    ipcMain.handle(
      "settings:get-connector-scope",
      async (event, rawKind: unknown): Promise<ConnectorScopePrompt> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const kind = requireSingleConnectorKind(rawKind);
        const mgr = deps.connectorManager?.() ?? null;
        return mgr ? mgr.getScopePrompt(kind) : CONNECTOR_SCOPE_PROMPTS[kind];
      },
    );
    ipcMain.handle(
      "settings:enable-connector",
      async (
        event,
        raw: unknown,
      ): Promise<
        { ok: true; connector: ConnectorStatusView; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const parsed = EnableConnectorIpcSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            ok: false,
            error:
              parsed.error.issues[0]?.message ??
              "Explicit single-connector kind and scopePromptConfirmed: true are required.",
          };
        }
        try {
          const kind = requireSingleConnectorKind(parsed.data.kind);
          const mgr = deps.connectorManager?.() ?? null;
          if (mgr) {
            const connector = await mgr.enableConnector(kind, {
              scopePromptConfirmed: parsed.data.scopePromptConfirmed,
              sources: parsed.data.sources,
              approvedRoots: parsed.data.approvedRoots,
            });
            return { ok: true, connector, view: settingsView() };
          }
          const key = connectorConfigKey(kind);
          const cur = config.value.connectors;
          const nowIso = new Date().toISOString();
          const prevEntry = cur[key];
          const updatedEntry = {
            ...prevEntry,
            enabled: true,
            scopeConfirmed: true,
            scopeConfirmedAt: nowIso,
            sources:
              parsed.data.sources !== undefined ? [...parsed.data.sources] : [...prevEntry.sources],
            ...(key === "files"
              ? {
                  approvedRoots:
                    parsed.data.approvedRoots !== undefined
                      ? [...parsed.data.approvedRoots]
                      : [...cur.files.approvedRoots],
                }
              : {}),
          };
          await config.update({
            connectors: {
              ...cur,
              [key]: updatedEntry,
            },
          });
          await deps.onConnectorsChanged?.();
          const connector = connectorsViewNow().find((c) => c.kind === kind);
          if (!connector) {
            return { ok: false, error: `Unknown connector "${kind}".` };
          }
          return { ok: true, connector, view: settingsView() };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    ipcMain.handle(
      "settings:disable-connector",
      async (
        event,
        rawKind: unknown,
      ): Promise<
        { ok: true; connector: ConnectorStatusView; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        try {
          const kind = requireSingleConnectorKind(rawKind);
          const mgr = deps.connectorManager?.() ?? null;
          if (mgr) {
            const connector = await mgr.disableConnector(kind);
            return { ok: true, connector, view: settingsView() };
          }
          const key = connectorConfigKey(kind);
          const cur = config.value.connectors;
          await config.update({
            connectors: {
              ...cur,
              [key]: {
                ...cur[key],
                enabled: false,
                scopeConfirmed: false,
                scopeConfirmedAt: null,
              },
            },
          });
          await deps.onConnectorsChanged?.();
          const connector = connectorsViewNow().find((c) => c.kind === kind);
          if (!connector) {
            return { ok: false, error: `Unknown connector "${kind}".` };
          }
          return { ok: true, connector, view: settingsView() };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    ipcMain.handle(
      "settings:ingest-connector",
      async (
        event,
        rawKind: unknown,
      ): Promise<{ ok: true; result: ConnectorIngestResult } | { ok: false; error: string }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        try {
          const kind = requireSingleConnectorKind(rawKind);
          const mgr = deps.connectorManager?.() ?? null;
          if (!mgr) {
            return { ok: false, error: "MemoryConnectorManager is not initialized." };
          }
          const result = await mgr.ingestConnector(kind);
          return { ok: true, result };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    ipcMain.handle(
      "settings:clear-screen-timeline",
      async (event): Promise<{ ok: true; view: SettingsView }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        deps.connectorManager?.()?.getScreenTimeline()?.clear();
        return { ok: true, view: settingsView() };
      },
    );
    ipcMain.handle(
      "settings:run-dreaming",
      async (
        event,
      ): Promise<
        { ok: true; report: DreamingReport; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        if (!deps.runDreamingNow) {
          return { ok: false, error: "Idle dreaming runtime is not initialized." };
        }
        try {
          const report = await deps.runDreamingNow();
          return { ok: true, report, view: settingsView() };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    ipcMain.handle(
      "settings:check-connectivity",
      async (event): Promise<{ state: OfflineSettingsView; view: SettingsView }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        if (deps.checkConnectivity) {
          await deps.checkConnectivity();
        }
        const view = settingsView();
        return {
          state: view.offline ?? {
            online: !config.value.offline.forced,
            mode: config.value.offline.forced ? "offline_reduced" : "normal",
            forced: config.value.offline.forced,
            autoDetect: config.value.offline.autoDetect,
            queuedJobs: 0,
            lastCheckedAt: null,
            reachable: null,
            reason: null,
          },
          view,
        };
      },
    );
    ipcMain.handle(
      "settings:replay-offline-outbox",
      async (
        event,
      ): Promise<{
        replayed: number;
        failed: number;
        remaining: number;
        skippedOffline: boolean;
        view: SettingsView;
      }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const res = deps.replayOfflineOutbox
          ? await deps.replayOfflineOutbox()
          : { replayed: 0, failed: 0, remaining: 0, skippedOffline: false };
        return { ...res, view: settingsView() };
      },
    );
    ipcMain.handle("settings:list-skills", async (event): Promise<SkillIndexEntry[]> => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      if (deps.listSkills) return deps.listSkills();
      return new SkillMdLoader({ workspaceDir: workspaceDir() }).discoverIndex();
    });
    ipcMain.handle(
      "settings:preview-migration",
      async (
        event,
        raw: unknown,
      ): Promise<{ ok: true; report: MigrationImportReport } | { ok: false; error: string }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const parsed = MigrationIpcSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            ok: false,
            error: parsed.error.issues[0]?.message ?? "Invalid migration preview request.",
          };
        }
        try {
          const report = deps.previewMigration
            ? await deps.previewMigration(parsed.data)
            : await runAgentMigration({
                from: parsed.data.from,
                ...(parsed.data.sourceDir ? { sourceDir: parsed.data.sourceDir } : {}),
                targetDir: workspaceDir(),
                dryRun: true,
              });
          return { ok: true, report };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    ipcMain.handle(
      "settings:apply-migration",
      async (
        event,
        raw: unknown,
      ): Promise<
        | {
            ok: true;
            report: MigrationImportReport & {
              appliedSoul: false;
              soulHeldForReview: boolean;
              appliedMemories: number;
              appliedMcpServers: number;
            };
            view: SettingsView;
          }
        | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const parsed = MigrationIpcSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            ok: false,
            error: parsed.error.issues[0]?.message ?? "Invalid migration apply request.",
          };
        }
        try {
          if (deps.applyMigration) {
            const report = await deps.applyMigration(parsed.data);
            if (report.appliedMemories > 0) deps.onMemoryChanged?.();
            return { ok: true, report, view: settingsView() };
          }
          const baseReport = await runAgentMigration({
            from: parsed.data.from,
            ...(parsed.data.sourceDir ? { sourceDir: parsed.data.sourceDir } : {}),
            targetDir: workspaceDir(),
            dryRun: false,
            // Recorded, sealed, before any file of them is written, as her daemon does. With
            // her data locked they cannot be, and nothing is imported.
            beforeWrite: async (skills) => {
              const enc = deps.encryptedStore?.() ?? null;
              if (!enc) {
                throw new Error(
                  "Her data is not unlocked, so the skills could not be recorded and nothing was imported.",
                );
              }
              const record = await ImportedSkillRecord.open(enc);
              // Made at her first start, so missing means lost, or never started: only her
              // start can tell those apart (and record every skill there if it was lost).
              if (record.missing) {
                throw new Error(
                  "Her record of imported skills is not there yet, so the skills could not be recorded and nothing was imported. Start her once, then import again.",
                );
              }
              await record.add(skills);
            },
          });
          // An imported SOUL.md is held for the owner to read; it never becomes her character.
          let soulHeldForReview = false;
          if (parsed.data.applySoul && baseReport.soul) {
            await config.update({
              importedPersona: holdImportedPersona(baseReport.soul, parsed.data.from),
            });
            soulHeldForReview = true;
          }
          let appliedMemories = 0;
          const memStore = deps.memoryStore();
          if (parsed.data.applyMemories && baseReport.importedMemories.length > 0 && memStore) {
            for (const item of baseReport.importedMemories) {
              await memStore.save({
                kind: item.kind,
                text: item.text,
                tags: [...item.tags],
                source: "imported",
                provenanceClass: "imported",
                trust: "untrusted",
                tainted: true,
                classification: "local-only",
                reason: `Imported via user-initiated ${parsed.data.from} migration (untrusted local-only).`,
              });
              appliedMemories += 1;
            }
            deps.onMemoryChanged?.();
          }
          return {
            ok: true,
            report: {
              ...baseReport,
              appliedSoul: false,
              soulHeldForReview,
              appliedMemories,
              appliedMcpServers: 0,
            },
            view: settingsView(),
          };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    const syncErrorMessage = (error: unknown): string =>
      withoutSecrets(error instanceof Error ? error.message : String(error));
    const syncLockedError = (): string | null =>
      deps.encryptionLockState?.()?.locked
        ? "Her data is locked, so E2E sync pairing cannot run until it is unlocked."
        : null;

    ipcMain.handle("settings:sync-status", (event): SyncSettingsSummaryView => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      return syncStatusViewNow();
    });
    ipcMain.handle(
      "settings:sync-pair-begin",
      async (
        event,
      ): Promise<{ ok: true; info: PairingCodeInfo; view: SettingsView } | { ok: false; error: string }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const locked = syncLockedError();
        if (locked) return { ok: false, error: locked };
        if (!deps.syncPairBegin) {
          return { ok: false, error: "AstraDaemon is not running." };
        }
        try {
          const info = await deps.syncPairBegin();
          return { ok: true, info, view: settingsView() };
        } catch (error) {
          return { ok: false, error: syncErrorMessage(error) };
        }
      },
    );
    ipcMain.handle(
      "settings:sync-pair-cancel",
      (event): { ok: true; cancelled: boolean; view: SettingsView } | { ok: false; error: string } => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        try {
          const cancelled = deps.syncPairCancel?.() ?? false;
          return { ok: true, cancelled, view: settingsView() };
        } catch (error) {
          return { ok: false, error: syncErrorMessage(error) };
        }
      },
    );
    ipcMain.handle(
      "settings:sync-pair-confirm-incoming",
      async (
        event,
        raw: unknown,
      ): Promise<
        | { ok: true; status: "paired" | "awaiting_peer"; peer?: PairedDeviceInfo; view: SettingsView }
        | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const locked = syncLockedError();
        if (locked) return { ok: false, error: locked };
        const parsed = SyncPairIncomingConfirmSchema.safeParse(raw);
        if (!parsed.success) {
          return { ok: false, error: "A valid peer device id is required to confirm pairing." };
        }
        if (!deps.syncPairConfirmIncoming) {
          return { ok: false, error: "AstraDaemon is not running." };
        }
        try {
          const res = await deps.syncPairConfirmIncoming(parsed.data.nodeId);
          return {
            ok: true,
            status: res.status,
            ...(res.status === "paired" ? { peer: res.peer } : {}),
            view: settingsView(),
          };
        } catch (error) {
          return { ok: false, error: syncErrorMessage(error) };
        }
      },
    );
    ipcMain.handle(
      "settings:sync-pair-reject-incoming",
      (
        event,
        raw: unknown,
      ): { ok: true; rejected: boolean; view: SettingsView } | { ok: false; error: string } => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const parsed = SyncPairIncomingRejectSchema.safeParse(raw ?? {});
        if (!parsed.success) {
          return { ok: false, error: "Invalid pairing rejection request." };
        }
        try {
          const rejected = deps.syncPairRejectIncoming?.(parsed.data.nodeId) ?? false;
          return { ok: true, rejected, view: settingsView() };
        } catch (error) {
          return { ok: false, error: syncErrorMessage(error) };
        }
      },
    );
    ipcMain.handle(
      "settings:sync-pair-join-start",
      async (
        event,
        raw: unknown,
      ): Promise<
        { ok: true; pending: PendingOutgoingPairing; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const locked = syncLockedError();
        if (locked) return { ok: false, error: locked };
        const parsed = SyncPairJoinStartSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            ok: false,
            error: "Enter the other device's /sync URL and 12-character pairing code.",
          };
        }
        if (!deps.syncPairJoinStart) {
          return { ok: false, error: "AstraDaemon is not running." };
        }
        try {
          const pending = await deps.syncPairJoinStart({
            endpoint: parsed.data.endpoint,
            code: parsed.data.code,
            ...(parsed.data.label ? { label: parsed.data.label } : {}),
          });
          return { ok: true, pending, view: settingsView() };
        } catch (error) {
          return { ok: false, error: syncErrorMessage(error) };
        }
      },
    );
    ipcMain.handle(
      "settings:sync-pair-join-confirm",
      async (
        event,
        raw: unknown,
      ): Promise<
        { ok: true; peer: PairedDeviceInfo; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const locked = syncLockedError();
        if (locked) return { ok: false, error: locked };
        const parsed = SyncPairJoinConfirmSchema.safeParse(raw);
        if (!parsed.success) {
          return { ok: false, error: "Missing pairing confirmation ticket." };
        }
        if (!deps.syncPairJoinConfirm) {
          return { ok: false, error: "AstraDaemon is not running." };
        }
        try {
          const peer = await deps.syncPairJoinConfirm(parsed.data.ticket);
          return { ok: true, peer, view: settingsView() };
        } catch (error) {
          return { ok: false, error: syncErrorMessage(error) };
        }
      },
    );
    ipcMain.handle(
      "settings:sync-pair-join-cancel",
      (
        event,
        raw: unknown,
      ): { ok: true; cancelled: boolean; view: SettingsView } | { ok: false; error: string } => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const parsed = SyncPairJoinCancelSchema.safeParse(raw ?? {});
        if (!parsed.success) {
          return { ok: false, error: "Invalid cancel pairing request." };
        }
        try {
          const cancelled = deps.syncPairJoinCancel?.(parsed.data.ticket) ?? false;
          return { ok: true, cancelled, view: settingsView() };
        } catch (error) {
          return { ok: false, error: syncErrorMessage(error) };
        }
      },
    );
    ipcMain.handle(
      "settings:sync-run",
      async (
        event,
      ): Promise<
        { ok: true; result: SyncRunResultView; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const locked = syncLockedError();
        if (locked) return { ok: false, error: locked };
        if (!deps.syncRunNow) {
          return { ok: false, error: "AstraDaemon is not running." };
        }
        try {
          const result = await deps.syncRunNow();
          if (result.memoryApplied > 0) deps.onMemoryChanged?.();
          return { ok: true, result, view: settingsView() };
        } catch (error) {
          return { ok: false, error: syncErrorMessage(error) };
        }
      },
    );
    ipcMain.handle(
      "settings:sync-unpair",
      async (
        event,
        raw: unknown,
      ): Promise<{ ok: true; peerId: string; view: SettingsView } | { ok: false; error: string }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const locked = syncLockedError();
        if (locked) return { ok: false, error: locked };
        const parsed = SyncUnpairPeerSchema.safeParse(raw);
        if (!parsed.success) {
          return { ok: false, error: "A valid peer device id is required to unpair." };
        }
        if (!deps.syncUnpairPeer) {
          return { ok: false, error: "AstraDaemon is not running." };
        }
        try {
          const res = await deps.syncUnpairPeer(parsed.data.peerId);
          if (!res.ok) {
            return { ok: false, error: `No paired device found with id "${parsed.data.peerId}".` };
          }
          return { ok: true, peerId: res.peerId, view: settingsView() };
        } catch (error) {
          return { ok: false, error: syncErrorMessage(error) };
        }
      },
    );

    ipcMain.handle(
      "tactical:generate-gsi-token",
      async (
        event,
      ): Promise<{ ok: true; token: string; view: SettingsView } | { ok: false; error: string }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        try {
          const token = TacticalOfficerController.generateGsiAuthToken();
          const cur = config.value.tacticalOfficer;
          await config.update({
            tacticalOfficer: {
              ...cur,
              valveGsi: { ...cur.valveGsi, authToken: token },
            },
          });
          await deps.onTacticalOfficerChanged?.();
          return { ok: true, token, view: settingsView() };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );

    ipcMain.handle("tactical:clear-gsi-token", async (event): Promise<SettingsView> => {
      if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
      const cur = config.value.tacticalOfficer;
      await config.update({
        tacticalOfficer: {
          ...cur,
          valveGsi: { ...cur.valveGsi, enabled: false, authToken: "" },
        },
      });
      await deps.onTacticalOfficerChanged?.();
      return settingsView();
    });

    ipcMain.handle(
      "tactical:preview-gsi-config",
      (
        event,
        raw: unknown,
      ): { ok: true; config: TacticalGsiConfigResult } | { ok: false; error: string } => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const gameRaw =
          typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>)["game"] : null;
        const game = gameRaw === "dota2" ? "dota2" : "cs2";
        try {
          // Preview never sends a saved secret back to the renderer DOM.
          const cfg = generateValveGsiConfig({
            game,
            port: config.value.tacticalOfficer.valveGsi.port,
            token: "",
          });
          return { ok: true, config: cfg };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );

    ipcMain.handle(
      "tactical:save-gsi-config",
      async (
        event,
        raw: unknown,
      ): Promise<
        { ok: true; path: string; canceled: false } | { ok: false; canceled: boolean; error?: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const gameRaw =
          typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>)["game"] : null;
        const game = gameRaw === "dota2" ? "dota2" : "cs2";
        const cur = config.value.tacticalOfficer.valveGsi;
        const cfg = generateValveGsiConfig({
          game,
          port: cur.port,
          token: cur.authToken,
        });
        const owner = settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow : undefined;
        const saveOptions: Electron.SaveDialogOptions = {
          title:
            game === "cs2"
              ? "Save CS2 Game State Integration Config"
              : "Save Dota 2 Game State Integration Config",
          defaultPath: cfg.filename,
          filters: [{ name: "Valve Config (*.cfg)", extensions: ["cfg"] }],
        };
        const chosen = owner
          ? await dialog.showSaveDialog(owner, saveOptions)
          : await dialog.showSaveDialog(saveOptions);
        if (chosen.canceled || !chosen.filePath) {
          return { ok: false, canceled: true };
        }
        if (isInside(resolve(chosen.filePath), resolve(dataDir()))) {
          return {
            ok: false,
            canceled: false,
            error: "Refused to write a plain .cfg file inside Astra's sealed data folder. Choose your game's cfg folder instead.",
          };
        }
        try {
          await writeFileDurably(chosen.filePath, Buffer.from(cfg.content, "utf8"));
          return { ok: true, path: chosen.filePath, canceled: false };
        } catch (error) {
          return {
            ok: false,
            canceled: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );

    ipcMain.handle(
      "windowsAgent:probe",
      async (
        event,
      ): Promise<
        { ok: true; status: WindowsAgentPlatformStatus; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const ctrl = deps.windowsAgentPlatform?.() ?? null;
        if (!ctrl) {
          const fallback =
            deps.windowsAgentPlatformStatus?.() ??
            createOffWindowsAgentPlatformStatus(config.value.windowsAgentPlatform);
          return { ok: true, status: fallback, view: settingsView() };
        }
        try {
          const status = await ctrl.probe();
          sendWindowsAgentStatus(status);
          return { ok: true, status, view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      "windowsAgent:discover-connectors",
      async (
        event,
      ): Promise<
        { ok: true; status: WindowsAgentPlatformStatus; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const ctrl = deps.windowsAgentPlatform?.() ?? null;
        if (!ctrl) {
          return { ok: false, error: "Windows Agent Platform controller is not initialized." };
        }
        try {
          const status = await ctrl.discoverConnectors();
          sendWindowsAgentStatus(status);
          return { ok: true, status, view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      "windowsAgent:set-connector-approval",
      async (
        event,
        raw: unknown,
      ): Promise<
        { ok: true; status: WindowsAgentPlatformStatus; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
        const connectorId =
          typeof rec["connectorId"] === "string" ? rec["connectorId"].trim().toLowerCase() : "";
        if (!connectorId || connectorId.length > 120) {
          return { ok: false, error: "Invalid Windows ODR connector ID." };
        }
        const approved = rec["approved"] === true;
        try {
          const cur = config.value.windowsAgentPlatform;
          const nextSet = new Set(cur.approvedConnectorIds.map((id) => id.trim().toLowerCase()));
          if (approved) {
            if (nextSet.size >= MAX_APPROVED_ODR_CONNECTORS && !nextSet.has(connectorId)) {
              return {
                ok: false,
                error: `At most ${MAX_APPROVED_ODR_CONNECTORS} Windows ODR connectors may be approved.`,
              };
            }
            nextSet.add(connectorId);
          } else {
            nextSet.delete(connectorId);
          }
          await config.update({
            windowsAgentPlatform: {
              ...cur,
              approvedConnectorIds: [...nextSet],
            },
          });
          await deps.onWindowsAgentPlatformChanged?.();
          const status =
            deps.windowsAgentPlatformStatus?.() ??
            createOffWindowsAgentPlatformStatus(config.value.windowsAgentPlatform);
          sendWindowsAgentStatus(status);
          return { ok: true, status, view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      "windowsAgent:preview-manifest",
      (
        event,
      ): { ok: true; preview: OdrManifestPreviewResult } | { ok: false; error: string } => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        try {
          const ctrl = deps.windowsAgentPlatform?.() ?? null;
          if (ctrl) {
            return { ok: true, preview: ctrl.previewManifest() };
          }
          const mc = config.value.listeners.mcpServer;
          const built = buildAstraOdrManifest({
            serverId: config.value.windowsAgentPlatform.outboundServerId,
            mcpHost: mc.host,
            mcpPort: mc.port,
            outboundMcpEnabled: mc.enabled,
            outboundMcpHasToken: mc.bearerToken.trim().length >= 32,
          });
          return {
            ok: true,
            preview: {
              ok: true,
              serverId: built.serverId,
              filename: built.filename,
              manifestJson: built.manifestJson,
              msixExtensionXml: built.msixExtensionXml,
              cliRegisterCommand: built.cliRegisterCommand,
              cliUnregisterCommand: built.cliUnregisterCommand,
              requiresLoopbackMcpServer: built.requiresLoopbackMcpServer,
              outboundMcpReady: built.outboundMcpReady,
              note: built.note,
            },
          };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      "windowsAgent:export-manifest",
      async (
        event,
      ): Promise<
        { ok: true; path: string; bytes: number; canceled: false } | { ok: false; canceled: boolean; error?: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const mc = config.value.listeners.mcpServer;
        const built = buildAstraOdrManifest({
          serverId: config.value.windowsAgentPlatform.outboundServerId,
          mcpHost: mc.host,
          mcpPort: mc.port,
          outboundMcpEnabled: mc.enabled,
          outboundMcpHasToken: mc.bearerToken.trim().length >= 32,
        });
        const owner = settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow : undefined;
        const saveOptions: Electron.SaveDialogOptions = {
          title: "Export Windows ODR MCP Manifest",
          defaultPath: built.filename,
          filters: [{ name: "ODR Manifest JSON (*.json)", extensions: ["json"] }],
        };
        const chosen = owner
          ? await dialog.showSaveDialog(owner, saveOptions)
          : await dialog.showSaveDialog(saveOptions);
        if (chosen.canceled || !chosen.filePath) {
          return { ok: false, canceled: true };
        }
        if (isInside(resolve(chosen.filePath), resolve(dataDir()))) {
          return {
            ok: false,
            canceled: false,
            error:
              "Refused to write a plain ODR manifest inside Astra's sealed data folder. Choose a folder outside dataDir.",
          };
        }
        try {
          const written = await writeOdrManifestDurably(chosen.filePath, built.manifest, {
            dataDir: dataDir(),
          });
          return { ok: true, path: written.path, bytes: written.bytes, canceled: false };
        } catch (error) {
          return {
            ok: false,
            canceled: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );

    ipcMain.handle(
      "windowsAgent:register-outbound",
      async (
        event,
      ): Promise<
        { ok: true; result: OdrRegistrationActionResult; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const ctrl = deps.windowsAgentPlatform?.() ?? null;
        if (!ctrl) {
          return { ok: false, error: "Windows Agent Platform controller is not initialized." };
        }
        try {
          const result = await ctrl.registerOutbound();
          return { ok: true, result, view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      "windowsAgent:unregister-outbound",
      async (
        event,
      ): Promise<
        { ok: true; result: OdrRegistrationActionResult; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const ctrl = deps.windowsAgentPlatform?.() ?? null;
        if (!ctrl) {
          return { ok: false, error: "Windows Agent Platform controller is not initialized." };
        }
        try {
          const result = await ctrl.unregisterOutbound();
          return { ok: true, result, view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      "windowsAgent:verify-outbound",
      async (
        event,
      ): Promise<
        { ok: true; result: OdrRegistrationActionResult; view: SettingsView } | { ok: false; error: string }
      > => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const ctrl = deps.windowsAgentPlatform?.() ?? null;
        if (!ctrl) {
          return { ok: false, error: "Windows Agent Platform controller is not initialized." };
        }
        try {
          const result = await ctrl.verifyOutbound();
          return { ok: true, result, view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    const runCustomBrain = async <M extends CustomBrainRpcMethod>(
      method: M,
      params: CustomBrainRpcMap[M]["request"],
      onProgress?: (progress: CustomBrainDownloadProgressView) => void,
    ): Promise<CustomBrainRpcMap[M]["response"]> => {
      if (deps.customBrainCall) {
        return deps.customBrainCall(method, params, onProgress);
      }
      const mgr = deps.customBrainManager?.() ?? null;
      const gov = deps.resourceGovernor?.() ?? null;
      switch (method) {
        case CUSTOM_BRAIN_RPC_METHODS.list: {
          if (mgr) return mgr.list() as CustomBrainRpcMap[M]["response"];
          return {
            activeCustomBrainId: config.value.customBrain.activeCustomBrainId,
            models: config.value.customBrain.models.map((entry) => ({
              entry,
              active: config.value.customBrain.activeCustomBrainId === entry.id,
              onDisk: true,
              missingShards: [],
            })),
          } as CustomBrainRpcMap[M]["response"];
        }
        case CUSTOM_BRAIN_RPC_METHODS.inspectHf: {
          if (!mgr) throw new Error("CustomBrainModelManager is not initialized.");
          const req = params as CustomBrainInspectHfRequest;
          return (await mgr.inspectHf({
            source: req.source,
            ...(req.expectedSha256 ? { expectedSha256: req.expectedSha256 } : {}),
          })) as CustomBrainRpcMap[M]["response"];
        }
        case CUSTOM_BRAIN_RPC_METHODS.importHf: {
          if (!mgr) throw new Error("CustomBrainModelManager is not initialized.");
          const req = params as CustomBrainImportHfRequest;
          if (req.userConsented !== true) {
            throw new Error(
              "Explicit user consent is required before downloading a custom Hugging Face model.",
            );
          }
          const entry = await mgr.importHf({
            source: req.source,
            userConsented: true,
            ...(req.id ? { id: req.id } : {}),
            ...(req.label ? { label: req.label } : {}),
            ...(req.expectedSha256 ? { expectedSha256: req.expectedSha256 } : {}),
            ...(req.expectedShardSha256s ? { expectedShardSha256s: req.expectedShardSha256s } : {}),
            ...(req.verifyLfsEtag !== undefined ? { verifyLfsEtag: req.verifyLfsEtag } : {}),
            ...(req.activate !== undefined ? { activate: req.activate } : {}),
            ...(req.cleanupPartialOnAbort !== undefined
              ? { cleanupPartialOnAbort: req.cleanupPartialOnAbort }
              : {}),
            ...(req.notes ? { notes: req.notes } : {}),
            ...(onProgress ? { onProgress } : {}),
          });
          return { entry } as CustomBrainRpcMap[M]["response"];
        }
        case CUSTOM_BRAIN_RPC_METHODS.remove: {
          if (!mgr) throw new Error("CustomBrainModelManager is not initialized.");
          const req = params as CustomBrainRemoveRequest;
          return (await mgr.remove(req.id, {
            deleteFiles: req.deleteFiles === true,
          })) as CustomBrainRpcMap[M]["response"];
        }
        case CUSTOM_BRAIN_RPC_METHODS.bindLocal: {
          if (!mgr) throw new Error("CustomBrainModelManager is not initialized.");
          const req = params as CustomBrainBindLocalRequest;
          const entry = await mgr.bindLocalGguf({
            filePath: req.filePath,
            ...(req.id ? { id: req.id } : {}),
            ...(req.label ? { label: req.label } : {}),
            ...(req.expectedSha256 ? { expectedSha256: req.expectedSha256 } : {}),
            ...(req.activate !== undefined ? { activate: req.activate } : {}),
            ...(req.notes ? { notes: req.notes } : {}),
          });
          return { entry } as CustomBrainRpcMap[M]["response"];
        }
        case CUSTOM_BRAIN_RPC_METHODS.bindEndpoint: {
          if (!mgr) throw new Error("CustomBrainModelManager is not initialized.");
          const req = params as CustomBrainBindEndpointRequest;
          let notes = req.notes?.trim() || "";
          if (req.apiKeyEnv !== undefined && req.apiKeyEnv.trim() !== "") {
            const envVar = req.apiKeyEnv.trim();
            if (!isSafeEnvVarName(envVar)) {
              throw new Error(
                `Invalid apiKeyEnv "${envVar}": must be an environment variable name (A-Z, 0-9, _), never a raw secret key.`,
              );
            }
            const tag = `API key env: ${envVar}`;
            notes = notes ? `${notes} | ${tag}` : tag;
          }
          const entry = await mgr.bindEnterpriseEndpoint({
            baseUrl: req.baseUrl,
            modelId: req.modelId,
            ...(req.id ? { id: req.id } : {}),
            ...(req.label ? { label: req.label } : {}),
            ...(req.recommendedMinVramGb !== undefined
              ? { recommendedMinVramGb: req.recommendedMinVramGb }
              : {}),
            ...(req.activate !== undefined ? { activate: req.activate } : {}),
            ...(notes ? { notes } : {}),
          });
          const locality = classifyEndpointLocality(entry.baseUrl ?? req.baseUrl);
          return { entry, locality } as CustomBrainRpcMap[M]["response"];
        }
        case CUSTOM_BRAIN_RPC_METHODS.setActive: {
          if (!mgr) throw new Error("CustomBrainModelManager is not initialized.");
          const req = params as CustomBrainSetActiveRequest;
          const entry = await mgr.setActive(req.id);
          return {
            activeCustomBrainId: entry?.id ?? null,
            entry,
          } as CustomBrainRpcMap[M]["response"];
        }
        case CUSTOM_BRAIN_RPC_METHODS.recommendProfile: {
          if (!gov) throw new Error("ResourceGovernor is not initialized.");
          const req = (params ?? {}) as HardwareRecommendProfileRequest;
          const requestedProfile = isVramBudgetProfileSetting(req.vramBudgetProfile)
            ? req.vramBudgetProfile
            : undefined;
          if (req.apply === true) {
            const nextProfile = requestedProfile ?? config.value.hardware.vramBudgetProfile;
            const nextCpuCap =
              typeof req.cpuRamCapMb === "number" &&
              Number.isFinite(req.cpuRamCapMb) &&
              req.cpuRamCapMb >= 0
                ? Math.trunc(req.cpuRamCapMb)
                : config.value.hardware.cpuRamCapMb;
            await config.update({
              hardware: {
                vramBudgetProfile: nextProfile,
                cpuRamCapMb: nextCpuCap,
              },
            });
            gov.setVramBudgetProfile(() => config.value.hardware.vramBudgetProfile);
          }
          return {
            configuredProfile: config.value.hardware.vramBudgetProfile,
            configuredCpuRamCapMb: config.value.hardware.cpuRamCapMb,
            recommendation: gov.recommendProfile(requestedProfile),
            snapshot: gov.getSnapshot(),
          } as CustomBrainRpcMap[M]["response"];
        }
      }
    };

    ipcMain.handle(
      CUSTOM_BRAIN_IPC_CHANNELS.list,
      async (event): Promise<CustomBrainIpcEnvelope<CustomBrainListResponse, SettingsView>> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        try {
          const data = await runCustomBrain(CUSTOM_BRAIN_RPC_METHODS.list, {});
          return { ok: true, data, view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      CUSTOM_BRAIN_IPC_CHANNELS.inspectHf,
      async (
        event,
        raw: unknown,
      ): Promise<CustomBrainIpcEnvelope<CustomBrainInspectHfResponse, SettingsView>> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        if (!raw || typeof raw !== "object") {
          return { ok: false, error: "Invalid inspectHf request." };
        }
        try {
          const data = await runCustomBrain(
            CUSTOM_BRAIN_RPC_METHODS.inspectHf,
            raw as CustomBrainInspectHfRequest,
          );
          return { ok: true, data, view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      CUSTOM_BRAIN_IPC_CHANNELS.importHf,
      async (
        event,
        raw: unknown,
      ): Promise<CustomBrainIpcEnvelope<CustomBrainImportHfResponse, SettingsView>> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        if (deps.encryptionLockState?.()?.locked) {
          return { ok: false, error: "Encrypted storage is currently locked." };
        }
        if (!raw || typeof raw !== "object") {
          return { ok: false, error: "Invalid importHf request." };
        }
        const req = raw as CustomBrainImportHfRequest;
        if (req.userConsented !== true) {
          return {
            ok: false,
            error:
              "Explicit user consent is required before downloading a custom Hugging Face model.",
          };
        }
        try {
          const data = await runCustomBrain(
            CUSTOM_BRAIN_RPC_METHODS.importHf,
            req,
            (progress) => sendCustomBrainDownloadProgress(progress),
          );
          deps.onCustomBrainChanged?.();
          deps.rebuildTrayMenu();
          return { ok: true, data, view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      CUSTOM_BRAIN_IPC_CHANNELS.remove,
      async (
        event,
        raw: unknown,
      ): Promise<CustomBrainIpcEnvelope<CustomBrainRemoveResponse, SettingsView>> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        if (deps.encryptionLockState?.()?.locked) {
          return { ok: false, error: "Encrypted storage is currently locked." };
        }
        if (!raw || typeof raw !== "object") {
          return { ok: false, error: "Invalid remove request." };
        }
        try {
          const data = await runCustomBrain(
            CUSTOM_BRAIN_RPC_METHODS.remove,
            raw as CustomBrainRemoveRequest,
          );
          deps.onCustomBrainChanged?.();
          deps.rebuildTrayMenu();
          return { ok: true, data, view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      CUSTOM_BRAIN_IPC_CHANNELS.bindLocal,
      async (
        event,
        raw: unknown,
      ): Promise<CustomBrainIpcEnvelope<CustomBrainBindLocalResponse, SettingsView>> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        if (deps.encryptionLockState?.()?.locked) {
          return { ok: false, error: "Encrypted storage is currently locked." };
        }
        if (!raw || typeof raw !== "object") {
          return { ok: false, error: "Invalid bindLocal request." };
        }
        try {
          const data = await runCustomBrain(
            CUSTOM_BRAIN_RPC_METHODS.bindLocal,
            raw as CustomBrainBindLocalRequest,
          );
          deps.onCustomBrainChanged?.();
          deps.rebuildTrayMenu();
          return { ok: true, data, view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      CUSTOM_BRAIN_IPC_CHANNELS.bindEndpoint,
      async (
        event,
        raw: unknown,
      ): Promise<CustomBrainIpcEnvelope<CustomBrainBindEndpointResponse, SettingsView>> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        if (deps.encryptionLockState?.()?.locked) {
          return { ok: false, error: "Encrypted storage is currently locked." };
        }
        if (!raw || typeof raw !== "object") {
          return { ok: false, error: "Invalid bindEndpoint request." };
        }
        try {
          const data = await runCustomBrain(
            CUSTOM_BRAIN_RPC_METHODS.bindEndpoint,
            raw as CustomBrainBindEndpointRequest,
          );
          deps.onCustomBrainChanged?.();
          deps.rebuildTrayMenu();
          return { ok: true, data, view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      CUSTOM_BRAIN_IPC_CHANNELS.setActive,
      async (
        event,
        raw: unknown,
      ): Promise<CustomBrainIpcEnvelope<CustomBrainSetActiveResponse, SettingsView>> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        if (deps.encryptionLockState?.()?.locked) {
          return { ok: false, error: "Encrypted storage is currently locked." };
        }
        if (!raw || typeof raw !== "object") {
          return { ok: false, error: "Invalid setActive request." };
        }
        try {
          const data = await runCustomBrain(
            CUSTOM_BRAIN_RPC_METHODS.setActive,
            raw as CustomBrainSetActiveRequest,
          );
          deps.onCustomBrainChanged?.();
          deps.rebuildTrayMenu();
          return { ok: true, data, view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
    );

    ipcMain.handle(
      CUSTOM_BRAIN_IPC_CHANNELS.vramProfile,
      async (
        event,
        raw?: unknown,
      ): Promise<CustomBrainIpcEnvelope<HardwareRecommendProfileResponse, SettingsView>> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const req =
          raw && typeof raw === "object" ? (raw as HardwareRecommendProfileRequest) : {};
        if (req.apply === true && deps.encryptionLockState?.()?.locked) {
          return { ok: false, error: "Encrypted storage is currently locked." };
        }
        try {
          const data = await runCustomBrain(CUSTOM_BRAIN_RPC_METHODS.recommendProfile, req);
          if (req.apply === true) {
            deps.onCustomBrainChanged?.();
            deps.rebuildTrayMenu();
          }
          return { ok: true, data, view: settingsView() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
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

    const buildDailyRitualsView = (): DailyRitualsStatusView => {
      const dr = deps.dailyRituals?.() ?? null;
      const cfg = config.value.dailyRituals;
      return {
        config: dr?.getConfig() ?? {
          morningHelloEnabled: cfg.morningHelloEnabled,
          eodWrapUpEnabled: cfg.eodWrapUpEnabled,
          milestoneCallbacksEnabled: cfg.milestoneCallbacksEnabled,
          gameLullBanterEnabled: cfg.gameLullBanterEnabled,
          morningWindow: { startHour: cfg.morningStartHour, endHour: cfg.morningEndHour },
          eodWindow: { startHour: cfg.eodStartHour, endHour: cfg.eodEndHour },
          gameBanterCooldownMs: 15 * 60_000,
          maxBanterPerSession: 3,
        },
        scrapbook: dr?.listScrapbook() ?? [],
        daysTogether:
          dr?.daysTogether() ??
          daysAboard(config.value.firstMetAt ?? new Date().toISOString(), new Date()),
        openLoopsCount: deps.openLoops?.()?.listActive().length ?? 0,
      };
    };

    const resolveDailyRitualsView = async (): Promise<DailyRitualsStatusView> => {
      const dr = deps.dailyRituals?.() ?? null;
      if (dr) return buildDailyRitualsView();
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        const res = await remote
          .call<Partial<DailyRitualsStatusView>>("dailyRituals.status", {})
          .catch(() => null);
        if (res && res.config) {
          return {
            config: res.config,
            scrapbook: Array.isArray(res.scrapbook) ? res.scrapbook : [],
            daysTogether:
              typeof res.daysTogether === "number"
                ? res.daysTogether
                : daysAboard(config.value.firstMetAt ?? new Date().toISOString(), new Date()),
            openLoopsCount: typeof res.openLoopsCount === "number" ? res.openLoopsCount : 0,
          };
        }
      }
      return buildDailyRitualsView();
    };

    ipcMain.handle(
      "settings:daily-rituals-status",
      async (event): Promise<DailyRitualsStatusView> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        return resolveDailyRitualsView();
      },
    );

    ipcMain.handle(
      "settings:daily-rituals-configure",
      async (event, rawPatch?: unknown): Promise<DailyRitualsStatusView> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("updating daily rituals");
        const patchRec =
          rawPatch && typeof rawPatch === "object" && !Array.isArray(rawPatch)
            ? (rawPatch as Record<string, unknown>)
            : {};
        const patch = patchRec as DailyRitualsSettingsPatch;
        const rawMorningWindow =
          patchRec["morningWindow"] &&
          typeof patchRec["morningWindow"] === "object" &&
          !Array.isArray(patchRec["morningWindow"])
            ? (patchRec["morningWindow"] as Record<string, unknown>)
            : null;
        const rawEodWindow =
          patchRec["eodWindow"] &&
          typeof patchRec["eodWindow"] === "object" &&
          !Array.isArray(patchRec["eodWindow"])
            ? (patchRec["eodWindow"] as Record<string, unknown>)
            : null;
        const cur = config.value.dailyRituals;
        const clampHour = (val: unknown, fallback: number): number =>
          typeof val === "number" && Number.isInteger(val) && val >= 0 && val <= 23 ? val : fallback;
        const next = {
          morningHelloEnabled:
            typeof patch.morningHelloEnabled === "boolean"
              ? patch.morningHelloEnabled
              : cur.morningHelloEnabled,
          eodWrapUpEnabled:
            typeof patch.eodWrapUpEnabled === "boolean"
              ? patch.eodWrapUpEnabled
              : cur.eodWrapUpEnabled,
          milestoneCallbacksEnabled:
            typeof patch.milestoneCallbacksEnabled === "boolean"
              ? patch.milestoneCallbacksEnabled
              : cur.milestoneCallbacksEnabled,
          gameLullBanterEnabled:
            typeof patch.gameLullBanterEnabled === "boolean"
              ? patch.gameLullBanterEnabled
              : cur.gameLullBanterEnabled,
          morningStartHour: clampHour(
            patch.morningStartHour ?? rawMorningWindow?.["startHour"],
            cur.morningStartHour,
          ),
          morningEndHour: clampHour(
            patch.morningEndHour ?? rawMorningWindow?.["endHour"],
            cur.morningEndHour,
          ),
          eodStartHour: clampHour(
            patch.eodStartHour ?? rawEodWindow?.["startHour"],
            cur.eodStartHour,
          ),
          eodEndHour: clampHour(
            patch.eodEndHour ?? rawEodWindow?.["endHour"],
            cur.eodEndHour,
          ),
        };
        await config.update({ dailyRituals: next });
        const dr = deps.dailyRituals?.() ?? null;
        if (dr) {
          dr.configure({
            morningHelloEnabled: next.morningHelloEnabled,
            eodWrapUpEnabled: next.eodWrapUpEnabled,
            milestoneCallbacksEnabled: next.milestoneCallbacksEnabled,
            gameLullBanterEnabled: next.gameLullBanterEnabled,
            morningWindow: { startHour: next.morningStartHour, endHour: next.morningEndHour },
            eodWindow: { startHour: next.eodStartHour, endHour: next.eodEndHour },
          });
          return buildDailyRitualsView();
        }
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          await remote.call("dailyRituals.configure", {
            morningHelloEnabled: next.morningHelloEnabled,
            eodWrapUpEnabled: next.eodWrapUpEnabled,
            milestoneCallbacksEnabled: next.milestoneCallbacksEnabled,
            gameLullBanterEnabled: next.gameLullBanterEnabled,
            morningStartHour: next.morningStartHour,
            morningEndHour: next.morningEndHour,
            eodStartHour: next.eodStartHour,
            eodEndHour: next.eodEndHour,
            morningWindow: { startHour: next.morningStartHour, endHour: next.morningEndHour },
            eodWindow: { startHour: next.eodStartHour, endHour: next.eodEndHour },
          });
          return resolveDailyRitualsView();
        }
        return buildDailyRitualsView();
      },
    );

    ipcMain.handle(
      "settings:scrapbook-delete",
      async (event, raw?: unknown): Promise<{ deleted: boolean; view: DailyRitualsStatusView }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("deleting scrapbook entries");
        const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const id = typeof rec["id"] === "string" ? rec["id"].trim() : "";
        const dr = deps.dailyRituals?.() ?? null;
        if (dr) {
          const deleted = id ? await dr.deleteScrapbookEntry(id) : false;
          return { deleted, view: buildDailyRitualsView() };
        }
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          const res = await remote.call<{ deleted?: boolean }>("dailyRituals.deleteScrapbookEntry", {
            id,
          });
          return { deleted: res?.deleted === true, view: await resolveDailyRitualsView() };
        }
        throw new Error("Daily rituals scrapbook is unavailable while Astra is still starting.");
      },
    );

    ipcMain.handle(
      "settings:scrapbook-clear",
      async (event): Promise<DailyRitualsStatusView> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("clearing the scrapbook");
        const dr = deps.dailyRituals?.() ?? null;
        if (dr) {
          await dr.clearScrapbook();
          return buildDailyRitualsView();
        }
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          await remote.call("dailyRituals.clearScrapbook", {});
          return resolveDailyRitualsView();
        }
        throw new Error("Daily rituals scrapbook is unavailable while Astra is still starting.");
      },
    );

    ipcMain.handle(
      "settings:episodic-forget-today",
      async (event, raw?: unknown): Promise<{ deleted: number; sinceIso: string }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("forgetting today's episodes");
        const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const includeRituals = rec["includeRituals"] === true;
        const graph = deps.episodicGraph?.() ?? null;
        if (graph) {
          const res = graph.forgetToday();
          if (includeRituals && res.sinceIso) {
            const sinceMs = Date.parse(res.sinceIso);
            if (Number.isFinite(sinceMs)) {
              await deps.openLoops?.()?.forgetSince(sinceMs).catch(() => undefined);
              await deps.dailyRituals?.()?.forgetScrapbookSince(sinceMs).catch(() => undefined);
            }
          }
          return { deleted: res.deletedCount, sinceIso: res.sinceIso };
        }
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          const res = await remote.call<{ deletedCount?: number; sinceIso?: string }>(
            "episodic.forgetToday",
            { includeRituals },
          );
          return {
            deleted: typeof res?.deletedCount === "number" ? res.deletedCount : 0,
            sinceIso: typeof res?.sinceIso === "string" ? res.sinceIso : new Date().toISOString(),
          };
        }
        throw new Error("Episodic memory is unavailable while Astra is still starting.");
      },
    );

    ipcMain.handle(
      "settings:episodic-forget-last-hour",
      async (event, raw?: unknown): Promise<{ deleted: number; sinceIso: string }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("forgetting recent episodes");
        const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const includeRituals = rec["includeRituals"] === true;
        const graph = deps.episodicGraph?.() ?? null;
        if (graph) {
          const res = graph.forgetLastHour();
          if (includeRituals && res.sinceIso) {
            const sinceMs = Date.parse(res.sinceIso);
            if (Number.isFinite(sinceMs)) {
              await deps.openLoops?.()?.forgetSince(sinceMs).catch(() => undefined);
              await deps.dailyRituals?.()?.forgetScrapbookSince(sinceMs).catch(() => undefined);
            }
          }
          return { deleted: res.deletedCount, sinceIso: res.sinceIso };
        }
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          const res = await remote.call<{ deletedCount?: number; sinceIso?: string }>(
            "episodic.forgetLastHour",
            { includeRituals },
          );
          return {
            deleted: typeof res?.deletedCount === "number" ? res.deletedCount : 0,
            sinceIso: typeof res?.sinceIso === "string" ? res.sinceIso : new Date().toISOString(),
          };
        }
        throw new Error("Episodic memory is unavailable while Astra is still starting.");
      },
    );

    ipcMain.handle(
      "settings:install-anpack",
      async (event, raw?: unknown): Promise<CommunityAnpackInstallView> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("importing community packs");
        const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        let sourceDir = typeof rec["sourceDir"] === "string" ? rec["sourceDir"].trim() : "";
        const sourceKind: "catalog" | "community" =
          rec["sourceKind"] === "catalog" ? "catalog" : "community";
        if (!sourceDir) {
          const openOpts: Electron.OpenDialogOptions = {
            title: "Select unpacked .anpack community folder",
            properties: ["openDirectory"],
          };
          const picked = settingsWindow
            ? await dialog.showOpenDialog(settingsWindow, openOpts)
            : await dialog.showOpenDialog(openOpts);
          if (picked.canceled || !picked.filePaths[0]) {
            return {
              ok: false,
              canceled: true,
              packName: null,
              kind: null,
              installedDir: null,
              untrusted: true,
              autoApplyAllowed: false,
              enabledByDefault: false,
              violations: [],
            };
          }
          sourceDir = picked.filePaths[0];
        }
        const installRootDir = join(deps.workspaceDir?.() ?? workspaceDir(), ".agents", "workshop-packs");
        const installed = await installCommunityAnpack({
          sourceDir,
          installRootDir,
          sourceKind,
        });
        // Persona packs are ALWAYS quarantined (`untrusted: true`, `autoApplyAllowed: false`) and NEVER auto-applied.
        return {
          ok: installed.ok,
          packName: installed.manifest?.name ?? null,
          kind: installed.manifest?.kind ?? null,
          installedDir: installed.installedDir,
          untrusted: installed.untrusted,
          autoApplyAllowed: installed.autoApplyAllowed,
          enabledByDefault: installed.enabledByDefault,
          violations: [...installed.violations],
        };
      },
    );

    ipcMain.handle(
      "settings:doctor-status",
      async (event): Promise<DoctorReport> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        return runDoctor({
          fix: false,
          dataDir: deps.dataDir?.() ?? dataDir(),
          encryptedStore: deps.encryptedStore?.() ?? null,
        });
      },
    );

    ipcMain.handle(
      NATIVE_VOICE_IPC_CHANNELS.micHotplugState,
      (event): MicHotplugState | null => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        return deps.micHotplugState?.() ?? null;
      },
    );

    ipcMain.handle(
      NATIVE_VOICE_IPC_CHANNELS.micDevicePreference,
      async (event, raw?: unknown): Promise<{ ok: boolean }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const pref: Partial<MicDevicePreference> = {};
        if (typeof rec["preferredDeviceId"] === "string") {
          pref.preferredDeviceId = rec["preferredDeviceId"].trim().slice(0, 200);
        }
        if (typeof rec["preferredLabel"] === "string") {
          pref.preferredLabel = rec["preferredLabel"].trim().slice(0, 200);
        }
        if (typeof rec["preferredGroupId"] === "string") {
          pref.preferredGroupId = rec["preferredGroupId"].trim().slice(0, 200);
        }
        if (typeof rec["autoRebind"] === "boolean") {
          pref.autoRebind = rec["autoRebind"];
        }
        await deps.selectMicDevice?.(pref);
        return { ok: true };
      },
    );

    ipcMain.handle(
      NATIVE_VOICE_IPC_CHANNELS.callHushingState,
      (event): CallHushingState | null => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        return deps.callHushingState?.() ?? null;
      },
    );

    ipcMain.handle(
      NATIVE_VOICE_IPC_CHANNELS.expressiveTtsStatus,
      (event): ExpressiveGpuTtsStatus | null => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        return deps.expressiveTtsStatus?.() ?? null;
      },
    );

    ipcMain.handle(
      "settings:cloud-profile-card-get",
      async (
        event,
      ): Promise<{
        state: CloudProfileCardState | null;
        preview: CloudProfileCardPreview | null;
      }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        const card = deps.cloudProfileCard?.() ?? null;
        if (card) {
          return { state: card.getState(), preview: card.previewForCloud() };
        }
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          const [state, preview] = await Promise.all([
            remote.call<CloudProfileCardState | null>("cloudProfileCard.get", {}).catch(() => null),
            remote
              .call<CloudProfileCardPreview | null>("cloudProfileCard.preview", {})
              .catch(() => null),
          ]);
          return { state, preview };
        }
        return { state: null, preview: null };
      },
    );

    ipcMain.handle(
      "settings:cloud-profile-card-set",
      async (
        event,
        raw?: unknown,
      ): Promise<{
        state: CloudProfileCardState | null;
        preview: CloudProfileCardPreview | null;
      }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("updating Cloud Profile Card");
        const rec =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
        const rawFields =
          rec["fields"] && typeof rec["fields"] === "object" && !Array.isArray(rec["fields"])
            ? (rec["fields"] as Record<string, unknown>)
            : rec;
        const input: Partial<CloudProfileCardFields> & { enabled?: boolean } = {};
        if (typeof rec["enabled"] === "boolean") input.enabled = rec["enabled"];
        if (typeof rawFields["displayName"] === "string") input.displayName = rawFields["displayName"];
        if (typeof rawFields["tonePreferences"] === "string") {
          input.tonePreferences = rawFields["tonePreferences"];
        }
        if (typeof rawFields["displayPreferences"] === "string") {
          input.displayPreferences = rawFields["displayPreferences"];
        }
        if (typeof rawFields["staticBio"] === "string") input.staticBio = rawFields["staticBio"];
        const card = deps.cloudProfileCard?.() ?? null;
        if (card) {
          const state = await card.setCard(input, { source: "manual_owner_input" });
          return { state, preview: card.previewForCloud() };
        }
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          return remote.call<{
            state: CloudProfileCardState | null;
            preview: CloudProfileCardPreview | null;
          }>("cloudProfileCard.set", {
            ...input,
            source: "manual_owner_input",
          });
        }
        throw new Error("CloudProfileCardStore is not initialized.");
      },
    );

    ipcMain.handle(
      "settings:cloud-profile-card-clear",
      async (
        event,
      ): Promise<{
        state: CloudProfileCardState | null;
        preview: CloudProfileCardPreview | null;
      }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("clearing Cloud Profile Card");
        const card = deps.cloudProfileCard?.() ?? null;
        if (card) {
          const state = await card.clear({ source: "manual_owner_input" });
          return { state, preview: card.previewForCloud() };
        }
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          return remote.call<{
            state: CloudProfileCardState | null;
            preview: CloudProfileCardPreview | null;
          }>("cloudProfileCard.clear", {});
        }
        return { state: null, preview: null };
      },
    );

    ipcMain.handle(
      "settings:mission-approve-recovery",
      async (event, raw?: unknown): Promise<{ ok: boolean; reason?: string }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("approving a mission recovery proposal");
        const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const missionId = typeof rec["missionId"] === "string" ? rec["missionId"].trim() : "";
        const proposalId = typeof rec["proposalId"] === "string" ? rec["proposalId"].trim() : "";
        if (!missionId || !proposalId) {
          return { ok: false, reason: 'Requires "missionId" and "proposalId".' };
        }
        if (deps.approveMissionRecovery) {
          const res = await deps.approveMissionRecovery(missionId, proposalId);
          return { ok: res.ok, ...(res.reason ? { reason: res.reason } : {}) };
        }
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          return remote.call<{ ok: boolean; reason?: string }>("mission.approveRecoveryProposal", {
            missionId,
            proposalId,
          });
        }
        const board = deps.board?.() ?? null;
        if (board) {
          const res = await board.approveRecoveryProposal(missionId, proposalId, { from: "pc" });
          return { ok: res.ok, ...(res.reason ? { reason: res.reason } : {}) };
        }
        return { ok: false, reason: "Mission board is not initialized." };
      },
    );

    ipcMain.handle(
      "settings:mission-reject-recovery",
      async (event, raw?: unknown): Promise<{ ok: boolean }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("rejecting a mission recovery proposal");
        const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const missionId = typeof rec["missionId"] === "string" ? rec["missionId"].trim() : "";
        const proposalId = typeof rec["proposalId"] === "string" ? rec["proposalId"].trim() : "";
        if (!missionId || !proposalId) return { ok: false };
        if (deps.rejectMissionRecovery) {
          const ok = await deps.rejectMissionRecovery(missionId, proposalId);
          return { ok };
        }
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          return remote.call<{ ok: boolean }>("mission.rejectRecoveryProposal", {
            missionId,
            proposalId,
          });
        }
        const board = deps.board?.() ?? null;
        if (board) {
          const ok = await board.rejectRecoveryProposal(missionId, proposalId, { from: "pc" });
          return { ok };
        }
        return { ok: false };
      },
    );

    ipcMain.handle(
      COMMUNITY_PUBLISHER_IPC_CHANNELS.listKeys,
      async (event, raw?: unknown): Promise<CommunityPublisherKeyView[]> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("listing community publisher keys");
        const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const activeOnly = rec["activeOnly"] === true;
        const store = deps.communityKeyStore?.() ?? null;
        if (store) return store.listPublisherKeys({ activeOnly });
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          return remote.call<CommunityPublisherKeyView[]>(
            COMMUNITY_PUBLISHER_RPC_METHODS.listKeys,
            { activeOnly },
          );
        }
        return [];
      },
    );

    ipcMain.handle(
      COMMUNITY_PUBLISHER_IPC_CHANNELS.summary,
      async (event): Promise<CommunityKeyringSummaryView> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("reading community publisher keyring summary");
        const store = deps.communityKeyStore?.() ?? null;
        if (store) return store.getSummary();
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          return remote.call<CommunityKeyringSummaryView>(
            COMMUNITY_PUBLISHER_RPC_METHODS.summary,
            {},
          );
        }
        return {
          sealed: false,
          scope: "wasm-only",
          activeKeyCount: 0,
          revokedKeyCount: 0,
          expiredKeyCount: 0,
          devPinCount: 0,
          keys: [],
          devPins: [],
        };
      },
    );

    ipcMain.handle(
      COMMUNITY_PUBLISHER_IPC_CHANNELS.addKey,
      async (event, raw?: unknown): Promise<CommunityPublisherKeyView> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("adding community publisher key");
        const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const label = typeof rec["label"] === "string" ? rec["label"] : "";
        const publicKeyPem = typeof rec["publicKeyPem"] === "string" ? rec["publicKeyPem"] : "";
        const expiresAt =
          typeof rec["expiresAt"] === "string" && rec["expiresAt"].trim()
            ? rec["expiresAt"].trim()
            : undefined;
        const allowedPluginIds = Array.isArray(rec["allowedPluginIds"])
          ? rec["allowedPluginIds"].filter((v): v is string => typeof v === "string")
          : undefined;
        const store = deps.communityKeyStore?.() ?? null;
        if (store) {
          return store.addPublisherKey({
            callerOrigin: "pc-local",
            label,
            publicKeyPem,
            ...(expiresAt ? { expiresAt } : {}),
            ...(allowedPluginIds && allowedPluginIds.length > 0 ? { allowedPluginIds } : {}),
          });
        }
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          return remote.call<CommunityPublisherKeyView>(COMMUNITY_PUBLISHER_RPC_METHODS.addKey, {
            callerOrigin: "pc-local",
            label,
            publicKeyPem,
            ...(expiresAt ? { expiresAt } : {}),
            ...(allowedPluginIds && allowedPluginIds.length > 0 ? { allowedPluginIds } : {}),
          });
        }
        throw new Error("Community publisher keyring is not initialized.");
      },
    );

    ipcMain.handle(
      COMMUNITY_PUBLISHER_IPC_CHANNELS.revokeKey,
      async (event, raw?: unknown): Promise<CommunityPublisherKeyView> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("revoking community publisher key");
        const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const keyId = typeof rec["keyId"] === "string" ? rec["keyId"] : "";
        const store = deps.communityKeyStore?.() ?? null;
        if (store) {
          return store.revokePublisherKey({ callerOrigin: "pc-local", keyId });
        }
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          return remote.call<CommunityPublisherKeyView>(
            COMMUNITY_PUBLISHER_RPC_METHODS.revokeKey,
            { callerOrigin: "pc-local", keyId },
          );
        }
        throw new Error("Community publisher keyring is not initialized.");
      },
    );

    ipcMain.handle(
      COMMUNITY_PUBLISHER_IPC_CHANNELS.removeKey,
      async (event, raw?: unknown): Promise<{ removed: boolean }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("removing community publisher key");
        const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const keyId = typeof rec["keyId"] === "string" ? rec["keyId"] : "";
        const store = deps.communityKeyStore?.() ?? null;
        if (store) {
          const removed = await store.removePublisherKey({ callerOrigin: "pc-local", keyId });
          return { removed };
        }
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          return remote.call<{ removed: boolean }>(COMMUNITY_PUBLISHER_RPC_METHODS.removeKey, {
            callerOrigin: "pc-local",
            keyId,
          });
        }
        throw new Error("Community publisher keyring is not initialized.");
      },
    );

    ipcMain.handle(
      COMMUNITY_PUBLISHER_IPC_CHANNELS.listDevPins,
      async (event): Promise<DevUnsignedWasmPinView[]> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("listing dev-unsigned WASM pins");
        const store = deps.communityKeyStore?.() ?? null;
        if (store) return store.listDevUnsignedPins();
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          return remote.call<DevUnsignedWasmPinView[]>(
            COMMUNITY_PUBLISHER_RPC_METHODS.listDevPins,
            {},
          );
        }
        return [];
      },
    );

    ipcMain.handle(
      COMMUNITY_PUBLISHER_IPC_CHANNELS.pinDevWasm,
      async (event, raw?: unknown): Promise<DevUnsignedWasmPinView> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("pinning dev-unsigned WASM plugin");
        const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const pluginId = typeof rec["pluginId"] === "string" ? rec["pluginId"] : "";
        const entrySha256 = typeof rec["entrySha256"] === "string" ? rec["entrySha256"] : "";
        const manifestSha256 =
          typeof rec["manifestSha256"] === "string" ? rec["manifestSha256"] : "";
        const store = deps.communityKeyStore?.() ?? null;
        if (store) {
          return store.pinDevUnsignedWasm({
            callerOrigin: "pc-local",
            pluginId,
            entrySha256,
            manifestSha256,
          });
        }
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          return remote.call<DevUnsignedWasmPinView>(
            COMMUNITY_PUBLISHER_RPC_METHODS.pinDevWasm,
            { callerOrigin: "pc-local", pluginId, entrySha256, manifestSha256 },
          );
        }
        throw new Error("Community publisher keyring is not initialized.");
      },
    );

    ipcMain.handle(
      COMMUNITY_PUBLISHER_IPC_CHANNELS.unpinDevWasm,
      async (event, raw?: unknown): Promise<{ unpinned: boolean }> => {
        if (!fromSettingsWindow(event)) throw new Error("Not allowed from here.");
        assertDataUnlocked("unpinning dev-unsigned WASM plugin");
        const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const pluginId = typeof rec["pluginId"] === "string" ? rec["pluginId"] : "";
        const store = deps.communityKeyStore?.() ?? null;
        if (store) {
          const unpinned = await store.unpinDevUnsignedWasm({
            callerOrigin: "pc-local",
            pluginId,
          });
          return { unpinned };
        }
        const remote = deps.attachedClient?.() ?? null;
        if (remote) {
          return remote.call<{ unpinned: boolean }>(COMMUNITY_PUBLISHER_RPC_METHODS.unpinDevWasm, {
            callerOrigin: "pc-local",
            pluginId,
          });
        }
        throw new Error("Community publisher keyring is not initialized.");
      },
    );

    registerTailscaleMeshIpc({
      station: () => deps.reach()?.station ?? null,
      fromTrustedWindow: (event) => fromSettingsWindow(event),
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
  };
}
