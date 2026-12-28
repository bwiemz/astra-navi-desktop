import { join } from "node:path";
import { app, ipcMain, type BaseWindow } from "electron";
import { safeBrainLabel } from "../../core/aiReport.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { KeyUnavailableError } from "../../core/encryptedStore.ts";
import { BRAIN_MODELS, findCatalogEntry, type BrainModel } from "../../core/models.ts";
import { describeEffectiveInferenceLocality } from "../../core/openaiBackend.ts";
import { aiReportsDir, dataDir, resolveBundledRoot, workspaceDir } from "../../core/paths.ts";
import {
  collectConfigRedactionLists,
  type ConfigRedactionSource,
} from "../../core/supportBundle.ts";
import {
  registerVmcBridgeIpc,
  VmcBridge,
  type VmcBridgeIpcRegistration,
} from "../../core/vmcBridge.ts";
import type {
  AttachedDaemonClient,
  AttachedPresenceSnapshot,
} from "../../daemon/attachedClient.ts";
import type { AstraDaemon } from "../../daemon/runtime.ts";
import type {
  LiveSubtitlesTelemetry,
  PerchStatus,
  PerchTelemetry,
  Presence,
  WebcamPauseReason,
} from "../../shared/ipc.ts";
import type { PluginSandboxPlatformSummary } from "../../shared/wasmPluginSandbox.ts";
import { createOffWindowsAgentPlatformStatus } from "../../shared/windowsAgentPlatform.ts";
import { registerFleetIpc } from "../fleetIpc.ts";
import type { LiveSubtitlesController } from "../liveSubtitles.ts";
import { registerMcpDirectoryIpc } from "../mcpDirectoryIpc.ts";
import { registerMcpIpc } from "../mcpIpc.ts";
import { registerPluginConnectionsIpc } from "../pluginConnectionsIpc.ts";
import type { SettingsController } from "../settingsIpc.ts";
import { canBeSeen } from "../stageWindow.ts";
import type { WorkbenchDeps } from "../workbenchIpc.ts";

export function buildWorkbenchControllerDeps(ctx: {
  appOrigin: string;
  config: ConfigStore;
  getDaemon: () => AstraDaemon | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  getLockedEncryptionError?: () => KeyUnavailableError | null;
  readRepairListRpc: () => Promise<unknown>;
}): Omit<WorkbenchDeps, "relaunchApp"> {
  return {
    appOrigin: ctx.appOrigin,
    config: ctx.config,
    dataDir,
    workspaceDir: workspaceDir(),
    pluginsDir: join(resolveBundledRoot(app.getAppPath()), "plugins"),
    communityKeyStore: () => ctx.getDaemon()?.getCommunityKeyStore() ?? null,
    pluginPins: async () => (await ctx.getDaemon()?.getMcpHub()?.loadedLockfile()) ?? null,
    onPluginsChanged: async () => {
      await ctx.getDaemon()?.syncPluginsFromConfig();
    },
    onVaultChanged: () => {
      ctx.getDaemon()?.syncRoutingAndOfflineFromConfig();
    },
    reindexVault: () => ctx.getDaemon()?.reindexVault() ?? Promise.resolve(null),
    encryptedStore: () => ctx.getDaemon()?.getEncryptedStore() ?? null,
    exclusionPolicy: () => ctx.getDaemon()?.getMemoryStore()?.getExclusionPolicy() ?? null,
    syncEngine: () => ctx.getDaemon()?.getSyncEngine() ?? null,
    syncBridge: () => ctx.getDaemon()?.getSyncBridge() ?? null,
    ensureSync: () => {
      const daemon = ctx.getDaemon();
      return daemon ? daemon.ensureSyncSubsystem() : null;
    },
    board: () => ctx.getDaemon()?.getMissionBoard() ?? null,
    approvalDesk: () => ctx.getDaemon()?.getApprovalDesk() ?? null,
    memoryStore: () => ctx.getDaemon()?.getMemoryStore() ?? null,
    episodic: () => ctx.getDaemon()?.getEpisodicGraph() ?? null,
    orders: () => ctx.getDaemon()?.getStandingOrders() ?? null,
    skills: () => ctx.getDaemon()?.getCompiledSkills() ?? null,
    traces: {
      list: () => ctx.getDaemon()?.traces.list() ?? [],
      clear: () => ctx.getDaemon()?.traces.clear(),
    } as never,
    recall: () => ctx.getDaemon()?.getRecall() ?? null,
    brain: () => ctx.getDaemon()?.getBrain() ?? null,
    mcpHub: () => ctx.getDaemon()?.getMcpHub() ?? null,
    roomProtocols: () => ctx.getDaemon()?.getRoomProtocols() ?? null,
    projectGraph: () => ctx.getDaemon()?.getProjectGraph() ?? null,
    a2aFleet: () => ctx.getDaemon()?.getA2aFleet() ?? null,
    subWorkerCow: () => ctx.getDaemon()?.getSubWorkerCow() ?? null,
    visionVpi: () => ctx.getDaemon()?.getVisionVpi() ?? null,
    hardwareAuthConcierge: () => ctx.getDaemon()?.getHardwareAuthConcierge() ?? null,
    homeCluster: () => ctx.getDaemon()?.getHomeCluster() ?? null,
    durableHtn: () => ctx.getDaemon()?.getDurableHtn() ?? null,
    whiteBoxProbes: () => ctx.getDaemon()?.getWhiteBoxProbes() ?? null,
    vharness: () => ctx.getDaemon()?.getVHarness() ?? null,
    projectLoraDgm: () => ctx.getDaemon()?.getProjectLoraDgm() ?? null,
    causalGround: () => ctx.getDaemon()?.getCausalGround() ?? null,
    sel4Edge: () => ctx.getDaemon()?.getSel4Edge() ?? null,
    omniShadow: () => ctx.getDaemon()?.getOmniShadow() ?? null,
    roomTwin: () => ctx.getDaemon()?.getRoomTwin() ?? null,
    roboticsSafety: () => ctx.getDaemon()?.getRoboticsSafety() ?? null,
    visualGrounder: () => ctx.getDaemon()?.getVisualGrounder() ?? null,
    actionTransactionRunner: () => ctx.getDaemon()?.getActionTransactionRunner() ?? null,
    reach: () => ctx.getDaemon()?.getReach() ?? null,
    isLocked: () => Boolean(ctx.getLockedEncryptionError?.() || ctx.getDaemon()?.isLocked()),
    assertDataUnlocked: (actionLabel: string) => {
      const err = ctx.getLockedEncryptionError?.();
      if (err) {
        throw new Error(
          err.message || `Her encrypted data is locked; unlock it before ${actionLabel}.`,
        );
      }
      if (ctx.getDaemon()?.isLocked()) {
        throw new Error(`Her encrypted data is locked; unlock it before ${actionLabel}.`);
      }
    },
    attachedClient: () => ctx.getAttachedClient(),
    repairList: ctx.readRepairListRpc,
    retryBrainRepair: () => {
      const attachedClient = ctx.getAttachedClient();
      return attachedClient
        ? attachedClient.call("repair.retry", { target: "brain" })
        : (ctx.getDaemon()?.invokeRpc("repair.retry", { target: "brain" }) ??
          Promise.reject(new Error("AstraDaemon is not running.")));
    },
    codeFixCall: (method, params) => {
      const attachedClient = ctx.getAttachedClient();
      return attachedClient
        ? attachedClient.call(method, params)
        : (ctx.getDaemon()?.invokeRpc(method, params) ??
          Promise.reject(new Error("AstraDaemon is not running.")));
    },
    everydayCall: (method, params) => {
      const attachedClient = ctx.getAttachedClient();
      return attachedClient
        ? attachedClient.call(method, params)
        : (ctx.getDaemon()?.invokeRpc(method, params) ??
          Promise.reject(new Error("AstraDaemon is not running.")));
    },
    daemonEmbedded: () => ctx.getDaemon() !== null,
  };
}

export function emitStagePresenceBundle(ctx: {
  config: ConfigStore;
  daemon: AstraDaemon | null;
  mainWindow: BaseWindow | null;
  attachedMode: boolean;
  attachedPresence: AttachedPresenceSnapshot | null;
  brainAsleep: boolean;
  asleepFor?: string;
  webcamPausedReason: WebcamPauseReason;
  perchStatus: PerchStatus;
  liveSubtitlesController: LiveSubtitlesController | null;
  latestContextTainted: boolean;
  setLatestContextTainted: (tainted: boolean) => void;
  latestPerchTelemetry: PerchTelemetry;
  latestSubtitlesTelemetry: LiveSubtitlesTelemetry;
  latestPluginSandboxTelemetry: PluginSandboxPlatformSummary;
  sendToWindow: (channel: string, payload?: unknown) => void;
  sendCustomBrainTelemetry: () => void;
}): void {
  const { config, daemon, attachedMode, attachedPresence } = ctx;
  const board = daemon?.getMissionBoard();
  const missions = daemon?.getMissions();
  const research = daemon?.getResearch();
  const reach = daemon?.getReach();
  const agentQueue = daemon?.getAgentQueue();
  const activeJobs = attachedMode
    ? (attachedPresence?.activeJobs ?? 0)
    : (missions?.running ?? 0) +
      (research?.busy ? 1 : 0) +
      (board?.list().filter((m) => m.state === "running").length ?? 0) +
      (agentQueue?.listSync().filter((j) => j.state === "running").length ?? 0);
  const perchActive =
    config.value.windowPerching &&
    ctx.perchStatus.state !== "off" &&
    ctx.perchStatus.state !== "paused" &&
    ctx.perchStatus.state !== "unsupported";
  const liveTaint = daemon?.getBrain()?.getContextTaintState();
  const contextTainted = liveTaint
    ? liveTaint.readOutsideText || liveTaint.visualTaint
    : ctx.latestContextTainted;
  ctx.setLatestContextTainted(contextTainted);
  const activeGrants = attachedMode
    ? 0
    : (daemon?.getSafetyHandle()?.grantStore.activeCount() ?? 0);
  ctx.sendToWindow("stage:presence", {
    visible: ctx.mainWindow ? canBeSeen(ctx.mainWindow) : false,
    asleep: ctx.brainAsleep,
    ...(ctx.brainAsleep && ctx.asleepFor !== undefined ? { asleepFor: ctx.asleepFor } : {}),
    webcamPausedReason: ctx.webcamPausedReason,
    activeJobs,
    activeGrants,
    contextTainted,
    ...(liveTaint?.lineage ? { taintLineage: liveTaint.lineage } : {}),
    attached: attachedMode,
    senses: {
      watching: attachedMode
        ? (attachedPresence?.watching ?? config.value.sight.watch)
        : config.value.sight.watch,
      hearingPc: attachedMode
        ? (attachedPresence?.hearingPc ?? config.value.hearing.pcAudio)
        : config.value.hearing.pcAudio,
      liveSubtitles: Boolean(ctx.liveSubtitlesController?.isActive),
      webcamPresence: config.value.webcamPresence && ctx.webcamPausedReason === null,
      hologramMode: config.value.hologramMode && ctx.webcamPausedReason === null,
      windowPerching: perchActive,
      station: {
        open: attachedMode
          ? (attachedPresence?.stationOpen ?? false)
          : (reach?.station?.running ?? false),
        paired: attachedMode
          ? (attachedPresence?.stationPaired ?? 0)
          : (reach?.station?.devices().length ?? 0),
      },
      handsOff: attachedMode
        ? (attachedPresence?.handsOff ?? config.value.handsOff)
        : config.value.handsOff,
      doNotDisturb: attachedMode
        ? (attachedPresence?.doNotDisturb ?? config.value.doNotDisturb)
        : config.value.doNotDisturb,
      waitingForName: attachedMode
        ? (attachedPresence?.waitingForName ?? config.value.voice.alwaysListening)
        : config.value.voice.alwaysListening,
      machines: config.value.fleet.machines.map((machine) => machine.name).slice(0, 6),
      hasCalendar: config.value.agenda.calendars.length > 0,
    },
  } satisfies Presence);
  ctx.sendToWindow("stage:perch-telemetry", ctx.latestPerchTelemetry);
  ctx.sendToWindow("stage:subtitles-telemetry", ctx.latestSubtitlesTelemetry);
  ctx.sendToWindow(
    "stage:windows-agent-telemetry",
    daemon?.getWindowsAgentPlatformStatus() ??
      createOffWindowsAgentPlatformStatus(config.value.windowsAgentPlatform),
  );
  ctx.sendToWindow("stage:plugin-sandbox-telemetry", ctx.latestPluginSandboxTelemetry);
  ctx.sendCustomBrainTelemetry();
}

export function buildAiReportContextHelper(ctx: {
  config: ConfigStore;
  daemon: AstraDaemon | null;
  stationUsername: string | null;
  redactionExtras: Pick<
    ConfigRedactionSource,
    "ideBridge" | "wasmPlugins" | "station" | "publisherKeys"
  >;
}) {
  const { config, daemon } = ctx;
  const loc =
    daemon?.getEffectiveInferenceLocality() ??
    describeEffectiveInferenceLocality({
      inference: config.value.inference,
      binding: config.value.routing.bindings["default"] ?? null,
      providers: config.value.providers,
    });
  const rawBrain = config.value.brain;
  const localBrainLabel =
    rawBrain in BRAIN_MODELS
      ? BRAIN_MODELS[rawBrain as BrainModel["id"]].label
      : (findCatalogEntry(rawBrain)?.model.label ?? safeBrainLabel(rawBrain));
  const brainLabel =
    loc.provider === "openai-compatible"
      ? `${config.value.inference.model.trim() || "OpenAI-compatible model"} (${loc.scope})`
      : loc.provider !== "local" && loc.provider !== "local-llama"
        ? loc.label
        : localBrainLabel;
  const redaction = collectConfigRedactionLists(
    {
      ...config.value,
      ...ctx.redactionExtras,
    },
    {
      stationUsername: ctx.stationUsername,
    },
  );
  return {
    appVersion: app.getVersion(),
    reportsDir: aiReportsDir(),
    brainLabel,
    inferenceScope: loc.scope,
    extraSecrets: redaction.identifiers,
    mcpEnvSecrets: redaction.mcpCredentials,
    credentialSecrets: redaction.credentials,
  };
}

export function registerSupplementalSettingsIpc(ctx: {
  config: ConfigStore;
  settings: SettingsController;
  getDaemon: () => AstraDaemon | null;
  getAttachedPresence: () => AttachedPresenceSnapshot | null;
  getLockedEncryptionError: () => KeyUnavailableError | null;
}): { vmcBridge: VmcBridge; vmcBridgeIpc: VmcBridgeIpcRegistration } {
  const { config, settings } = ctx;
  registerFleetIpc({
    config,
    fleet: () => ctx.getDaemon()?.getFleet() ?? null,
    fromSettingsWindow: settings.fromSettingsWindow,
    settingsView: settings.settingsView,
  });
  registerMcpIpc({
    config,
    mcpHub: () => ctx.getDaemon()?.getMcpHub() ?? null,
    mcpServersToConnect: async (servers) => {
      const daemon = ctx.getDaemon();
      return daemon ? daemon.mcpServersToConnect(servers) : [...servers];
    },
    fromSettingsWindow: settings.fromSettingsWindow,
    settingsView: settings.settingsView,
  });
  registerMcpDirectoryIpc({
    config,
    lockfileStore: () => ctx.getDaemon()?.getMcpLockfileStore() ?? null,
    mcpHub: () => ctx.getDaemon()?.getMcpHub() ?? null,
    mcpServersToConnect: async (servers) => {
      const daemon = ctx.getDaemon();
      return daemon ? daemon.mcpServersToConnect(servers) : [...servers];
    },
    fromSettingsWindow: settings.fromSettingsWindow,
    isHandsOff: () =>
      config.value.handsOff === true || ctx.getAttachedPresence()?.handsOff === true,
    encryptionLockState: () => {
      const err = ctx.getLockedEncryptionError();
      return err
        ? { locked: true, reason: "locked", message: err.message }
        : { locked: false };
    },
  });
  registerPluginConnectionsIpc({
    plugins: () => ctx.getDaemon(),
    fromSettingsWindow: settings.fromSettingsWindow,
  });
  const vmcBridge = new VmcBridge({ handsOff: config.value.handsOff === true });
  ctx.getDaemon()?.setVmcBridge(vmcBridge);
  const vmcBridgeIpc = registerVmcBridgeIpc<Electron.IpcMainInvokeEvent>(ipcMain, {
    bridge: vmcBridge,
    fromTrustedWindow: (event) => settings.fromSettingsWindow(event),
    assertDataUnlocked: (actionLabel) => {
      const err = ctx.getLockedEncryptionError();
      if (err) {
        throw new Error(
          err.message || `Her encrypted data is locked; unlock it before ${actionLabel}.`,
        );
      }
    },
    isHandsOff: () =>
      config.value.handsOff === true || ctx.getAttachedPresence()?.handsOff === true,
  });
  return { vmcBridge, vmcBridgeIpc };
}
