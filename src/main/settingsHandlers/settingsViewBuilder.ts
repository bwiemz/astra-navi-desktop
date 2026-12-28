import { existsSync } from "node:fs";
import { join } from "node:path";
import { daysAboard } from "../../core/clock.ts";
import { brainToCome } from "../../core/config.ts";
import { detectExistingCiphertextSync } from "../../core/encryptedStore.ts";
import {
  describeHelperModel,
  HELPER_MODEL_KEYS,
  type HelperModelStatus,
} from "../../core/helperModels.ts";
import { hasRecoveryEnvelope } from "../../core/keyRecovery.ts";
import { LANGUAGE_CODES, LANGUAGES } from "../../core/languages.ts";
import {
  CONNECTOR_KINDS,
  CONNECTOR_SCOPE_PROMPTS,
  connectorConfigKey,
} from "../../core/memoryConnectors/index.ts";
import { BRAIN_MODELS, findCatalogEntry, MOE_WORKSTATION_MODELS } from "../../core/models.ts";
import { describeInferenceLocality } from "../../core/openaiBackend.ts";
import { dataDir, modelBundleFile, modelsDir } from "../../core/paths.ts";
import { getLastMixedRestoreWarning } from "../../core/profileBackup.ts";
import type { StationAccount } from "../../core/stationAccount.ts";
import { wakeAliasWarnings } from "../../core/wakeName.ts";
import type { HardwareRecommendProfileResponse } from "../../shared/customBrainIpc.ts";
import { detectDistributionChannel, shouldCheckGithubUpdates } from "../../shared/distribution.ts";
import {
  DEFAULT_LIVE_SUBTITLES_OFF_DETAIL,
  DEFAULT_LIVE_SUBTITLES_STATUS,
} from "../../shared/liveSubtitles.ts";
import type {
  BootstrapStatusView,
  ConnectorStatusView,
  EncryptionRecoveryStatusView,
  SettingsView,
  SyncSettingsSummaryView,
} from "../../shared/settings.ts";
import {
  createOffTacticalOfficerStatus,
  toTacticalOfficerSettingsView,
} from "../../shared/tacticalOfficer.ts";
import { DEFAULT_PERCH_OFF_DETAIL } from "../../shared/windowPerching.ts";
import {
  createOffWindowsAgentPlatformStatus,
  toWindowsAgentPlatformSettingsView,
} from "../../shared/windowsAgentPlatform.ts";
import { buildMcpServerViews } from "../mcpIpc.ts";
import type { SettingsIpcDeps } from "../settingsIpc.ts";
import { buildExpressiveGpuTtsSettingsView } from "./voiceHardwareIpc.ts";

export interface SettingsViewState {
  deps: SettingsIpcDeps;
  /** Of this copy of the app; `null` when it cannot be known. */
  version: string | null;
  startAtLogin: boolean;
  handsAbilities: SettingsView["hands"];
  firewall: SettingsView["station"]["firewall"];
  phoneLink: boolean;
  canAskPassword: boolean;
  resetAsked: SettingsView["stationAccount"]["resetAsked"];
  lastBootstrapStatus: BootstrapStatusView | null;
  cachedAttachedVramRec: HardwareRecommendProfileResponse | null;
  stationAccount: () => StationAccount | null;
}

export function buildEncryptionStatusView(deps: SettingsIpcDeps): EncryptionRecoveryStatusView {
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

export function buildConnectorsStatusView(deps: SettingsIpcDeps): ConnectorStatusView[] {
  const mgr = deps.connectorManager?.() ?? null;
  if (mgr) return mgr.listConnectors();
  const cfg = deps.config.value.connectors;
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
      ...(kind === "files" ? { approvedRoots: [...cfg.files.approvedRoots] } : {}),
      ramOnly: prompt.ramOnly,
      scopePrompt: prompt,
    };
  });
}

export function buildHelperModelViews(deps: SettingsIpcDeps): HelperModelStatus[] {
  const known = deps.helperModels?.();
  if (known) return known;
  const dirs = {
    hub: join(modelsDir(), "speech"),
    pythonVoice: join(modelsDir(), "voice-hf"),
  };
  return HELPER_MODEL_KEYS.map((key) =>
    describeHelperModel(key, deps.config.value.helperModels[key] === true, dirs),
  );
}

/** Public sync pairing & listener snapshot for Settings (strictly whitelisted; zero keys/secrets). */
export function buildSyncStatusView(deps: SettingsIpcDeps): SyncSettingsSummaryView {
  const raw = deps.syncStatus?.();
  const sc = deps.config.value.listeners.sync;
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

export function buildSettingsViewSnapshot(
  state: SettingsViewState,
  overrides: Pick<
    SettingsView,
    "yieldToGames" | "quietInGames" | "leanMemory" | "readNotices" | "tier10" | "calendars"
  >,
): SettingsView {
  const { deps } = state;
  const { config } = deps;
  const { voice } = config.value;
  const reach = deps.reach();
  const designedVoices = deps.designedVoices();
  const fullVoiceReady = deps.fullVoiceReady();
  return {
    brain: config.value.brain,
    brainOnItsWay: brainToCome(config.value)?.tier ?? null,
    brains: [
      BRAIN_MODELS.small,
      BRAIN_MODELS.standard,
      BRAIN_MODELS.large,
      ...["muse-glimmer-1.5-30b", "qwen4-35b-a3b-moe"]
        .map((presetId) => {
          const entry = findCatalogEntry(presetId);
          return entry ? { ...entry.model, id: presetId } : null;
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null),
      { ...MOE_WORKSTATION_MODELS.largeMoe, id: "qwen3.5-35b-a3b-moe" },
      BRAIN_MODELS.xl,
    ].map((model) => ({
      id: model.id,
      label: `${model.label}, about ${model.vramGb} GB of graphics memory`,
      bytes: model.sizeBytes,
      vramGb: model.vramGb,
    })),
    language: config.value.language,
    languages: LANGUAGE_CODES.map((code) => ({ code, label: LANGUAGES[code].label })),
    voiceEngine: voice.engine === "full" && fullVoiceReady ? "full" : "light",
    voiceDesign: voice.design,
    voices: designedVoices,
    designedVoicesReady: fullVoiceReady,
    designedVoiceTooLarge:
      voice.engine === "full" &&
      fullVoiceReady &&
      deps.expressiveTtsStatus?.()?.lastFallbackReason === "vram-tier-below-16gb",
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
    presenceLockOnAway: config.value.presenceLockOnAway,
    morningBriefing: config.value.morningBriefing,
    startAtLogin: state.startAtLogin,
    idleUnloadMinutes: config.value.idleUnloadMinutes,
    thinkingTokens: config.value.thinkingTokens,
    yieldToGames: overrides.yieldToGames,
    quietInGames: overrides.quietInGames,
    leanMemory: overrides.leanMemory,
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
    calendars: overrides.calendars,
    headsUpMinutes: config.value.agenda.headsUpMinutes,
    workInPrograms: config.value.hands.inPrograms,
    hands: state.handsAbilities,
    station: (() => {
      const board = deps.board?.() ?? null;
      const pinned = board?.pinned() ?? null;
      const talking = reach?.station?.talkAllowed() ?? [];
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
        firewall: state.firewall,
        platform: process.platform,
        devices: (reach?.station?.devices() ?? []).map(({ id, name, pairedAt, lastSeenAt }) => ({
          id,
          name,
          pairedAt,
          lastSeenAt,
          talksSince: talking.find(({ deviceId }) => deviceId === id)?.since ?? null,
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
      set: state.stationAccount()?.exists ?? false,
      username: state.stationAccount()?.username ?? null,
      changedAt: state.stationAccount()?.changedAt ?? null,
      resetAsked: state.resetAsked,
    },
    phoneLink: state.phoneLink,
    pingPhone: config.value.devices.pingPhone,
    machines: config.value.fleet.machines.map((machine) => ({ ...machine })),
    mcpServers: buildMcpServerViews(config.value.mcp.servers, deps.mcpHub?.() ?? null),
    semanticRoutingStatus: deps.recall?.()?.embedder?.status?.() ?? "unavailable",
    recallModelDownloadAllowed: config.value.helperModels.recall,
    recallModelFailure: deps.recall?.()?.embedder?.lastFailure?.() ?? null,
    helperModels: buildHelperModelViews(deps),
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
      // An imported model that cannot be opened right now still counts as his choice.
      bundledLook: config.value.characterBundle === null && !existsSync(modelBundleFile()),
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
    companion: {
      agencyMode: config.value.companion.agencyMode,
    },
    vision: (() => {
      const st = deps.visionSidecar?.()?.status();
      const ready = Boolean(st?.modelReady && st?.mmprojReady);
      return {
        nativeVision: config.value.sight.nativeVision,
        groundingTier: config.value.sight.groundingTier ?? "brain-mmproj-2pass",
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
        executionEngineProfile: inf.executionEngineProfile ?? "speculative-ar-default",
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
    ...(deps.getNeuralAnimationStatus
      ? { stageNeuralAnimationStatus: deps.getNeuralAnimationStatus() }
      : {}),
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
    canAskPassword: state.canAskPassword,
    onboardingComplete: config.value.onboardingComplete,
    advancedSettings: config.value.advancedSettings,
    appearance: config.value.appearance,
    textSize: config.value.textSize,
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
      version: state.version,
    },
    desktopSessionNotice: deps.desktopSessionNotice?.() ?? null,
    ...(state.lastBootstrapStatus ? { bootstrapStatus: state.lastBootstrapStatus } : {}),
    damagedSealedFiles: deps.encryptedStore?.()?.getDamagedNonEssentialFiles() ?? [],
    restoreMixedStateWarning:
      deps.restoreMixedStateWarning?.() ??
      getLastMixedRestoreWarning(
        deps.encryptionLockState?.()?.dataDir || deps.encryptedStore?.()?.dataDir || dataDir(),
      ),
    encryption: buildEncryptionStatusView(deps),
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
    connectors: buildConnectorsStatusView(deps),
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
    sync: buildSyncStatusView(deps),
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
      : state.cachedAttachedVramRec
        ? { vramRecommendation: state.cachedAttachedVramRec }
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
