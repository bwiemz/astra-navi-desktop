import { join } from "node:path";
import type { Brain, TurnModelOverride } from "../../core/brain.ts";
import type { CascadeEscalationTarget } from "../../core/cascade.ts";
import type {
  CloudProfileCardFields,
  CloudProfileCardStore,
} from "../../core/cloudProfileCard.ts";
import type { Config, ConfigStore } from "../../core/config.ts";
import type { CostAuditLog } from "../../core/costAudit.ts";
import {
  safeHuggingFaceFetch,
  type CustomBrainModelEntry,
  type CustomBrainModelManager,
} from "../../core/customBrainModel.ts";
import {
  isLockedDefaultRuleId,
  type DataRoutingPolicy,
  type DataRoutingRule,
  type RoutingMode,
} from "../../core/dataRoutingPolicy.ts";
import {
  LocalEmbedder,
  RECALL_MODEL_NAME,
  RECALL_MODEL_SIZE_MB,
  type EmbedderStatus,
} from "../../core/embedder.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { LocalEngine } from "../../core/engine.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import { downloadHelperModel } from "../../core/helperModelDownload.ts";
import {
  aboutSize,
  describeHelperModel,
  HELPER_MODEL_KEYS,
  HELPER_MODELS,
  helperDownloadCommand,
  helperModelSizeMb,
  isHelperModelKey,
  type HelperModelDirs,
  type HelperModelKey,
  type HelperModelProgress,
  type HelperModelStatus,
  type MayDownloadHelper,
} from "../../core/helperModels.ts";
import {
  costAuditEntryForHybridOutcome,
  type HybridCloudCall,
  type HybridPipeline,
  type HybridPipelineRequest,
  type HybridPipelineResult,
} from "../../core/hybridPipeline.ts";
import { LlamaRpcTunnelManager } from "../../core/llamaRpcTunnel.ts";
import {
  ManagedLlamaServerBackend,
  resolveManagedLlamaAutoConfig,
} from "../../core/llamaServerBackend.ts";
import { BRAIN_MODELS } from "../../core/models.ts";
import {
  canRunOvernightSdft,
  SdftEpochManager,
  type SdftOvernightGateState,
} from "../../core/sdftEpochManager.ts";
import { findLlamaServerBinary } from "../../core/visionSidecar.ts";
import type { McpHub, McpServerConfig } from "../../core/mcpClient.ts";
import { validateLocalMlxUrl } from "../../core/mlxEngine.ts";
import { recordModelCallAttempt } from "../../core/modelCallGate.ts";
import {
  unusedBindingBaseUrlMessage,
  type GameModeLanFailoverConfig,
  type ModelRouter,
} from "../../core/modelRouter.ts";
import {
  hasRoutableNetworkInterface,
  type DeferredOutboxJob,
  type NetworkInterfacesProvider,
  type OfflineCoordinator,
  type OfflineState,
} from "../../core/offlineCoordinator.ts";
import {
  classifyInferenceEndpoint,
  describeEffectiveInferenceLocality,
  offMachineConsentKey,
  providerSendsToBindingBaseUrl,
  type EffectiveInferenceLocality,
  type OpenAiServerPreset,
} from "../../core/openaiBackend.ts";
import { modelsDir } from "../../core/paths.ts";
import {
  adapterBaseUrl,
  AnthropicAdapter,
  GeminiAdapter,
  isLocalOnlyLocality,
  LocalLlamaAdapter,
  MlxAdapter,
  OpenAiAdapter,
  validateProviderEndpointUrl,
  type ProviderAdapter,
  type ProviderKind,
} from "../../core/providers/index.ts";
import type { Recall } from "../../core/recall.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import {
  buildHuggingFaceSourceInput,
  classifyEndpointLocality,
  CUSTOM_BRAIN_RPC_METHODS,
  isSafeEnvVarName,
  isVramBudgetProfileSetting,
  selectGgufFromHfTree,
} from "../../shared/customBrainIpc.ts";
import { ALL_OPENAI_SERVER_PRESET_IDS } from "../../shared/openaiPresets.ts";
import type { DaemonIpcServer, DaemonRpcHandler } from "../ipcServer.ts";

/** Whether her notes are found by meaning (the recall model) or by their words only. */
export interface RecallModelStatus {
  model: string;
  sizeMb: number;
  /** The user's yes to fetching it from Hugging Face. */
  downloadAllowed: boolean;
  onDisk: boolean;
  state: EmbedderStatus;
  matching: "meaning" | "words";
  detail: string;
}

export const VALID_PROVIDER_KINDS: readonly ProviderKind[] = [
  "local-llama",
  "mlx",
  "openai",
  "anthropic",
  "gemini",
];
const VALID_ROUTING_MODES: readonly RoutingMode[] = [
  "local-only",
  "local-or-lan",
  "cloud-redacted",
  "cloud-allowed",
];
const VALID_OPENAI_PRESETS: readonly OpenAiServerPreset[] = ALL_OPENAI_SERVER_PRESET_IDS;

/** G23: how long her built-in model waits, at most, for a running reply before it unloads. */
export const BUILT_IN_UNLOAD_WAIT_MS = 10 * 60_000;
const BUILT_IN_UNLOAD_STEP_MS = 1_000;

export function isValidProviderKind(value: string): value is ProviderKind {
  return (VALID_PROVIDER_KINDS as readonly string[]).includes(value);
}

function isValidRoutingMode(value: string): value is RoutingMode {
  return (VALID_ROUTING_MODES as readonly string[]).includes(value);
}

function isValidOpenAiPreset(value: string): value is OpenAiServerPreset {
  return (VALID_OPENAI_PRESETS as readonly string[]).includes(value);
}

export interface CloudCascadeHandlerDeps {
  config: ConfigStore;
  dataPath: string;
  fetchImpl?: typeof fetch;
  offlineProbe?: () => Promise<boolean>;
  networkInterfaces?: NetworkInterfacesProvider;
  getEngine: () => LocalEngine | null;
  getEncryptedStore?: () => EncryptedStore | null;
  getBrain: () => Brain | null;
  getModelRouter: () => ModelRouter | null;
  getDataRoutingPolicy: () => DataRoutingPolicy | null;
  getOfflineCoordinator: () => OfflineCoordinator | null;
  getHybridPipeline: () => HybridPipeline | null;
  getCloudProfileCard: () => CloudProfileCardStore | null;
  getCustomBrainManager: () => CustomBrainModelManager | null;
  getResourceGovernor: () => ResourceGovernor | null;
  getGameWatch: () => GameWatch | null;
  getRecall: () => Recall | null;
  getMcpHub: () => McpHub | null;
  getCostAudit: () => CostAuditLog | null;
  getIpcServer: () => DaemonIpcServer | null;
  activeMcpServers: () => McpServerConfig[];
  syncWithPairedPeers: () => Promise<{ syncedPeers: number }>;
  syncVaultRagFromConfig: () => unknown;
  syncDreamingTimer: () => void;
  syncOfflineTimer: () => void;
  showNotice: (text: string) => void;
  onRouteChanged?: () => void;
  onError?: (source: string, error: unknown) => void;
  offMachineConsentedTargets: Set<string>;
}

export interface CloudCascadeController {
  getManagedLlamaServer(): ManagedLlamaServerBackend | null;
  getRpcTunnelManager(): LlamaRpcTunnelManager | null;
  disposeManagedLlamaServer(): Promise<void>;
  registerProvidersFromConfig(cfg: Config): void;
  /** G23: her replies to the built-in engine (true) in place of the managed server, or back. */
  setBuiltInEngineHold(held: boolean): Promise<void>;
  /** G23: true while her built-in engine stands in for the managed server. */
  isBuiltInEngineHeld(): boolean;
  /** G23: the server binary the managed server would run now, held or not; null with none. */
  managedServerBinary(): string | null;
  getEffectiveInferenceLocality(taskId?: string): EffectiveInferenceLocality;
  routeLocality(taskId?: string): EffectiveInferenceLocality;
  boundLocality(activeTask: string): EffectiveInferenceLocality;
  describeModelOverrideLocality(override: TurnModelOverride): EffectiveInferenceLocality;
  grantOffMachineSessionConsent(targetKey?: string): string;
  clearOffMachineSessionConsent(): void;
  getOffMachineConsentState(
    taskId?: string,
    modelOverride?: string,
  ): {
    activeTarget: EffectiveInferenceLocality;
    consentRequired: boolean;
    consented: boolean;
    consentedTargets: string[];
  };
  bindFromConfig(
    router: ModelRouter,
    taskId: string,
    binding: Config["routing"]["bindings"][string],
  ): void;
  syncPhase2RoutingFromConfig(cfg: Config): void;
  syncRoutingAndOfflineFromConfig(): void;
  hybridCloudTarget(taskId: string): { adapter: ProviderAdapter; modelId: string } | undefined;
  hybridCallLocality(call: HybridCloudCall): EffectiveInferenceLocality;
  runHybrid(
    request: HybridPipelineRequest,
    consent: { given: boolean; target: string | null },
  ): Promise<HybridPipelineResult>;
  applyActivatedCustomBrain(entry: CustomBrainModelEntry | null, updateBrain?: boolean): Promise<void>;
  resolveCustomHfSource(params: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
  hasOffMachineFeaturesEnabled(): boolean;
  probeConnectivityNow(): Promise<boolean>;
  setForcedOffline(forced: boolean): Promise<OfflineState | null>;
  noteOfflineState(state: OfflineState): void;
  awaitOfflineDeferral(): Promise<void>;
  deferRemoteMcpWhileOffline(): Promise<void>;
  handleOfflineReplayJob(job: DeferredOutboxJob): Promise<boolean | "skip">;
  mayDownloadHelper: MayDownloadHelper;
  recallModelStatus(): RecallModelStatus;
  allowRecallModelDownload(options?: { wait?: boolean }): Promise<RecallModelStatus>;
  helperModelStatus(): HelperModelStatus[];
  allowHelperModelDownload(
    keys: readonly HelperModelKey[],
    options?: { wait?: boolean },
  ): Promise<HelperModelStatus[]>;
  noteHelperModelsNeeded(what: string, keys: readonly HelperModelKey[]): void;
  getSdftEpochManager(): SdftEpochManager;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

export function createCloudCascadeHandlers(
  deps: CloudCascadeHandlerDeps,
): CloudCascadeController {
  let managedLlamaServer: ManagedLlamaServerBackend | null = null;
  let rpcTunnelManager: LlamaRpcTunnelManager | null = null;
  /**
   * G23: while self-repair holds her replies on the built-in engine (her brain's server would
   * not start), no server is built, whatever `resolveManagedLlamaAutoConfig` would pick.
   */
  let builtInEngineHeld = false;
  /** The last server let go: a hold waits for it, so one model is on the graphics card. */
  let serverLeaving: Promise<void> = Promise.resolve();
  /** A wait to unload her built-in model once the reply running on it ends; null when none. */
  let unloadWait: ReturnType<typeof setTimeout> | null = null;
  let sdftEpochManager: SdftEpochManager | null = null;
  let sdftEpochStoreRef: EncryptedStore | null = null;
  const getSdftEpochManager = (): SdftEpochManager => {
    const enc = deps.getEncryptedStore ? deps.getEncryptedStore() : null;
    if (deps.getEncryptedStore && !enc) {
      throw new Error(
        "Data vault is locked; SDFT epoch store requires an unlocked EncryptedStore.",
      );
    }
    if (!sdftEpochManager || sdftEpochStoreRef !== enc) {
      sdftEpochStoreRef = enc;
      sdftEpochManager = new SdftEpochManager({
        rootDir: join(deps.dataPath, "sdft-epochs"),
        encryptedStore: enc,
      });
    }
    return sdftEpochManager;
  };
  const warnedUnusedBindingUrls = new Set<string>();
  let lastEffectiveConsentTarget = "";
  const hybridCallsOut: EffectiveInferenceLocality[] = [];
  let offlineMode: OfflineState["mode"] = "normal";
  let offlineDeferral: Promise<void> = Promise.resolve();
  const helperDownloads = new Map<HelperModelKey, HelperModelProgress>();
  const helperNoticesShown = new Set<HelperModelKey>();

  const mayDownloadHelper: MayDownloadHelper = (key) => deps.config.value.helperModels[key] === true;

  function helperModelDirs(): HelperModelDirs {
    const models = modelsDir(deps.dataPath);
    return { hub: join(models, "speech"), pythonVoice: join(models, "voice-hf") };
  }

  function helperProgress(key: HelperModelKey): HelperModelProgress | undefined {
    const embedder = key === "recall" ? deps.getRecall()?.embedder : undefined;
    if (embedder instanceof LocalEmbedder) {
      return { downloading: embedder.status() === "downloading", failure: embedder.lastFailure() };
    }
    return helperDownloads.get(key);
  }

  async function fetchRecallModel(): Promise<void> {
    const recall = deps.getRecall();
    const embedder = recall?.embedder;
    if (embedder instanceof LocalEmbedder) await embedder.prepare();
    await recall?.warm();
  }

  const extraManagedBinDirs = [
    join(deps.dataPath, "bin"),
    "/usr/local/lib/ollama",
    "/usr/lib/ollama",
  ];

  /**
   * Whether these settings put her replies on the managed server, and the binary it would run:
   * found the way the server finds its own, so the hold fingerprints the file that is started.
   */
  function managedServerChoice(cfg: Config): {
    useManaged: boolean;
    binaryPath: string | null;
  } {
    const managedCfg = cfg.inference.managedLlamaServer;
    const activeBrainMeta = BRAIN_MODELS[cfg.brain as keyof typeof BRAIN_MODELS];
    const autoBrainModelPath = activeBrainMeta
      ? join(modelsDir(deps.dataPath), activeBrainMeta.fileName)
      : null;
    const binaryPath = findLlamaServerBinary(managedCfg?.binaryPath, extraManagedBinDirs);
    const autoDecision = resolveManagedLlamaAutoConfig({
      localEngine: cfg.inference.localEngine ?? "auto",
      managedEnabled: managedCfg?.enabled,
      configuredModelPath: managedCfg?.modelPath,
      activeBrainModelPath: autoBrainModelPath,
      configuredBinaryPath: managedCfg?.binaryPath,
      discoveredBinaryPath: binaryPath,
    });
    return {
      useManaged: autoDecision.useManagedLlama && autoDecision.resolvedModelPath !== null,
      binaryPath,
    };
  }

  function registerProvidersFromConfig(cfg: Config): void {
    const modelRouter = deps.getModelRouter();
    const engine = deps.getEngine();
    if (!modelRouter || !engine) return;
    const managedCfg = cfg.inference.managedLlamaServer;
    // A hold is read first: while her built-in engine stands in, the server is not built.
    if (!builtInEngineHeld && managedServerChoice(cfg).useManaged) {
      const configuredRpcTunnels = managedCfg?.rpcTunnels ?? [];
      const hadRpcManager = rpcTunnelManager !== null;
      if (configuredRpcTunnels.length > 0 && !rpcTunnelManager) {
        rpcTunnelManager = new LlamaRpcTunnelManager();
      } else if (configuredRpcTunnels.length === 0 && rpcTunnelManager) {
        const prevRpc = rpcTunnelManager;
        rpcTunnelManager = null;
        void prevRpc.killAll("rpc-tunnels-cleared").catch(() => undefined);
      }
      if (managedLlamaServer && hadRpcManager !== (rpcTunnelManager !== null)) {
        const prev = managedLlamaServer;
        managedLlamaServer = null;
        void prev.dispose().catch(() => undefined);
      }
      if (!managedLlamaServer) {
        const resourceGovernor = deps.getResourceGovernor();
        managedLlamaServer = new ManagedLlamaServerBackend({
          config: () => {
            const cur = deps.config.value.inference.managedLlamaServer;
            const curBrainMeta = BRAIN_MODELS[deps.config.value.brain as keyof typeof BRAIN_MODELS];
            const fallbackPath = curBrainMeta
              ? join(modelsDir(deps.dataPath), curBrainMeta.fileName)
              : "";
            const effectiveModelPath = (cur?.modelPath ?? "").trim() || fallbackPath;
            return {
              enabled:
                cur?.enabled === true ||
                (cur?.enabled !== false && deps.config.value.inference.localEngine !== "node-llama-cpp"),
              modelPath: effectiveModelPath,
              ...(cur?.modelId?.trim() ? { modelId: cur.modelId.trim() } : {}),
              mmprojPath: cur?.mmprojPath?.trim() || null,
              ...(cur?.binaryPath?.trim() ? { binaryPath: cur.binaryPath.trim() } : {}),
              ...(cur && cur.port > 0 ? { port: cur.port } : {}),
              contextSize: deps.config.value.contextSize,
              enableMtp: cur?.enableMtp === true,
              cpuMoeLayers: cur?.cpuMoeLayers ?? null,
              parallelSlots: cur?.parallelSlots ?? 2,
              ...(cur?.rpcTunnels && cur.rpcTunnels.length > 0
                ? { rpcTunnels: cur.rpcTunnels }
                : {}),
              idleUnloadMs:
                deps.config.value.idleUnloadMinutes > 0
                  ? deps.config.value.idleUnloadMinutes * 60_000
                  : 0,
              handsOff: deps.config.value.handsOff === true,
              dataDir: deps.dataPath,
            };
          },
          extraBinDirs: extraManagedBinDirs,
          idleUnloadMs:
            deps.config.value.idleUnloadMinutes > 0
              ? deps.config.value.idleUnloadMinutes * 60_000
              : 0,
          isHandsOff: () => deps.config.value.handsOff === true,
          dataDir: deps.dataPath,
          ...(rpcTunnelManager ? { rpcTunnelManager } : {}),
          ...(resourceGovernor ? { resourceGovernor } : {}),
          gpuBusy: () => (deps.getGameWatch()?.current()?.game ?? null) !== null,
          fetchImpl: deps.fetchImpl,
        });
      }
      modelRouter.registerProvider(managedLlamaServer);
    } else {
      if (managedLlamaServer) {
        const prev = managedLlamaServer;
        managedLlamaServer = null;
        serverLeaving = prev.dispose().catch(() => undefined);
      }
      if (rpcTunnelManager) {
        const prevRpc = rpcTunnelManager;
        rpcTunnelManager = null;
        void prevRpc.killAll("managed-llama-disabled").catch(() => undefined);
      }
      modelRouter.registerProvider(new LocalLlamaAdapter(engine.createLocalLlamaBridge(), cfg.brain));
    }
    modelRouter.registerProvider(new MlxAdapter({ fetchImpl: deps.fetchImpl }));
    if (cfg.providers.openai.enabled) {
      modelRouter.registerProvider(
        new OpenAiAdapter({
          baseUrl: cfg.providers.openai.baseUrl,
          model: cfg.providers.openai.model,
          apiKey: cfg.providers.openai.apiKey,
          fetchImpl: deps.fetchImpl,
        }),
      );
    } else {
      modelRouter.unregisterProvider("openai");
    }
    if (cfg.providers.anthropic.enabled) {
      modelRouter.registerProvider(
        new AnthropicAdapter({
          baseUrl: cfg.providers.anthropic.baseUrl,
          model: cfg.providers.anthropic.model,
          apiKey: cfg.providers.anthropic.apiKey,
          fetchImpl: deps.fetchImpl,
        }),
      );
    } else {
      modelRouter.unregisterProvider("anthropic");
    }
    if (cfg.providers.gemini.enabled) {
      modelRouter.registerProvider(
        new GeminiAdapter({
          baseUrl: cfg.providers.gemini.baseUrl,
          model: cfg.providers.gemini.model,
          apiKey: cfg.providers.gemini.apiKey,
          fetchImpl: deps.fetchImpl,
        }),
      );
    } else {
      modelRouter.unregisterProvider("gemini");
    }
  }

  function boundLocality(activeTask: string): EffectiveInferenceLocality {
    const cfg = deps.config.value;
    const binding =
      deps.getModelRouter()?.getExplicitBinding(activeTask) ??
      cfg.routing.bindings[activeTask] ??
      cfg.routing.bindings["default"];
    return describeEffectiveInferenceLocality({
      inference: cfg.inference,
      binding: binding
        ? {
            provider: binding.provider,
            modelId: binding.modelId,
            ...(binding.baseUrl ? { baseUrl: binding.baseUrl } : {}),
          }
        : null,
      providers: cfg.providers,
    });
  }

  function routeLocality(taskId?: string): EffectiveInferenceLocality {
    const engine = deps.getEngine();
    if (engine) {
      return engine.effectiveLocality(taskId);
    }
    return boundLocality(taskId ?? "default");
  }

  function getEffectiveInferenceLocality(taskId?: string): EffectiveInferenceLocality {
    const hybridOut = taskId === undefined ? hybridCallsOut.at(-1) : undefined;
    return hybridOut ?? routeLocality(taskId);
  }

  function describeModelOverrideLocality(override: TurnModelOverride): EffectiveInferenceLocality {
    return describeEffectiveInferenceLocality({
      inference: deps.config.value.inference,
      binding: { provider: override.provider, modelId: override.modelId },
      providers: deps.config.value.providers,
    });
  }

  function grantOffMachineSessionConsent(targetKey?: string): string {
    const loc = routeLocality();
    const key = targetKey?.trim() || offMachineConsentKey(loc);
    deps.offMachineConsentedTargets.add(key);
    deps.getBrain()?.grantOffMachineConsent(key);
    return key;
  }

  function clearOffMachineSessionConsent(): void {
    deps.offMachineConsentedTargets.clear();
    deps.getBrain()?.clearOffMachineConsent();
  }

  function getOffMachineConsentState(
    taskId?: string,
    modelOverride?: string,
  ): {
    activeTarget: EffectiveInferenceLocality;
    consentRequired: boolean;
    consented: boolean;
    consentedTargets: string[];
  } {
    let activeTarget: EffectiveInferenceLocality;
    const trimmedOverride = modelOverride?.trim();
    if (trimmedOverride) {
      const colon = trimmedOverride.indexOf(":");
      const providerRaw = colon > 0 ? trimmedOverride.slice(0, colon).trim() : "";
      const modelId = colon > 0 ? trimmedOverride.slice(colon + 1).trim() : "";
      if (isValidProviderKind(providerRaw) && modelId) {
        activeTarget = describeModelOverrideLocality({ provider: providerRaw, modelId });
      } else {
        activeTarget = routeLocality(taskId);
      }
    } else {
      activeTarget = routeLocality(taskId);
    }
    const key = offMachineConsentKey(activeTarget);
    const consented =
      !activeTarget.leavesMachine ||
      deps.offMachineConsentedTargets.has(key) ||
      (deps.getBrain()?.hasOffMachineConsent(key) ?? false);
    return {
      activeTarget,
      consentRequired: activeTarget.leavesMachine && !consented,
      consented,
      consentedTargets: [...deps.offMachineConsentedTargets],
    };
  }

  function bindFromConfig(
    router: ModelRouter,
    taskId: string,
    binding: Config["routing"]["bindings"][string],
  ): void {
    const savedUrl = binding.baseUrl?.trim();
    const keepUrl = savedUrl !== undefined && providerSendsToBindingBaseUrl(binding.provider);
    if (savedUrl && !keepUrl) {
      const warned = `${taskId}\u0000${binding.provider}\u0000${savedUrl}`;
      if (!warnedUnusedBindingUrls.has(warned)) {
        warnedUnusedBindingUrls.add(warned);
        let host = "an address";
        try {
          host = new URL(savedUrl).host || host;
        } catch {
          // Not a URL: named without it.
        }
        console.warn(
          `[daemon] routing.bindings.${taskId}: ignoring its baseUrl (${host}). ${unusedBindingBaseUrlMessage(binding.provider)}`,
        );
      }
    }
    router.bindTask({
      taskId,
      provider: binding.provider,
      modelId: binding.modelId,
      ...(keepUrl && binding.baseUrl ? { baseUrl: binding.baseUrl } : {}),
      ...(binding.preset ? { preset: binding.preset } : {}),
    });
  }

  function syncPhase2RoutingFromConfig(cfg: Config): void {
    const modelRouter = deps.getModelRouter();
    if (!modelRouter) return;
    const rawTarget = cfg.routing.cascadeTarget;
    const cascadeTarget: CascadeEscalationTarget | null = rawTarget
      ? {
          provider: rawTarget.provider,
          modelId: rawTarget.modelId,
          ...(rawTarget.baseUrl ? { baseUrl: rawTarget.baseUrl } : {}),
          ...(rawTarget.preset ? { preset: rawTarget.preset } : {}),
          ...(rawTarget.tlsCertSha256 ? { tlsCertSha256: rawTarget.tlsCertSha256 } : {}),
          ...(rawTarget.apiKey ? { apiKey: rawTarget.apiKey } : {}),
          ...(rawTarget.estimatedVramBytes !== undefined
            ? { estimatedVramBytes: rawTarget.estimatedVramBytes }
            : {}),
        }
      : null;
    modelRouter.setCascadeConfig(
      {
        enabled: cfg.routing.cascadeEnabled || cfg.tier10.modelCascade,
      },
      cascadeTarget,
    );

    const lan = cfg.routing.gameModeLanFailover;
    if (lan?.enabled && lan.baseUrl.trim() && lan.modelId.trim() && lan.tlsCertSha256.trim()) {
      const failoverCfg: GameModeLanFailoverConfig = {
        enabled: true,
        baseUrl: lan.baseUrl.trim(),
        modelId: lan.modelId.trim(),
        tlsCertSha256: lan.tlsCertSha256.trim(),
        ...(lan.apiKey.trim() ? { apiKey: lan.apiKey.trim() } : {}),
        preset: lan.preset,
        ...(lan.clientCertPem ? { clientCertPem: lan.clientCertPem } : {}),
        ...(lan.clientKeyPem ? { clientKeyPem: lan.clientKeyPem } : {}),
        ...(lan.caCertPem ? { caCertPem: lan.caCertPem } : {}),
      };
      try {
        modelRouter.setGameModeLanFailover(failoverCfg);
      } catch (err) {
        deps.onError?.("routing:gameModeLanFailover", err);
        modelRouter.setGameModeLanFailover(null);
      }
    } else {
      modelRouter.setGameModeLanFailover(null);
    }
  }

  function syncRoutingAndOfflineFromConfig(): void {
    const cfg = deps.config.value;
    const offlineCoordinator = deps.getOfflineCoordinator();
    offlineCoordinator?.setForcedOffline(cfg.offline.forced);
    offlineCoordinator?.setAutoDetect(cfg.offline.autoDetect);
    const dataRoutingPolicy = deps.getDataRoutingPolicy();
    if (dataRoutingPolicy) {
      dataRoutingPolicy.setRules(cfg.routing.rules, true);
    }
    const modelRouter = deps.getModelRouter();
    if (modelRouter) {
      registerProvidersFromConfig(cfg);
      for (const { taskId } of modelRouter.listBindings()) {
        if (!Object.hasOwn(cfg.routing.bindings, taskId)) modelRouter.unbindTask(taskId);
      }
      for (const [taskId, binding] of Object.entries(cfg.routing.bindings)) {
        bindFromConfig(modelRouter, taskId, binding);
      }
      syncPhase2RoutingFromConfig(cfg);
    }
    const nextLoc = routeLocality();
    const nextKey = nextLoc.leavesMachine ? offMachineConsentKey(nextLoc) : "";
    if (lastEffectiveConsentTarget && lastEffectiveConsentTarget !== nextKey) {
      clearOffMachineSessionConsent();
    }
    lastEffectiveConsentTarget = nextKey;
    deps.syncVaultRagFromConfig();
    deps.syncDreamingTimer();
    deps.syncOfflineTimer();
    deps.onRouteChanged?.();
  }

  function hybridCloudTarget(
    taskId: string,
  ): { adapter: ProviderAdapter; modelId: string } | undefined {
    const bound = deps.getModelRouter()?.boundAdapterForTask(taskId);
    if (!bound || isLocalOnlyLocality(bound.adapter.locality)) return undefined;
    return { adapter: bound.adapter, modelId: bound.binding.modelId };
  }

  function hybridCallLocality(call: HybridCloudCall): EffectiveInferenceLocality {
    const modelId = call.modelId ?? "";
    const baseUrl = adapterBaseUrl(call.adapter, modelId);
    return describeEffectiveInferenceLocality({
      inference: deps.config.value.inference,
      activeRoute: {
        provider: call.adapter.id,
        modelId,
        locality: call.adapter.locality,
        ...(baseUrl ? { baseUrl } : {}),
      },
      providers: deps.config.value.providers,
    });
  }

  async function runHybrid(
    request: HybridPipelineRequest,
    consent: { given: boolean; target: string | null },
  ): Promise<HybridPipelineResult> {
    const hybridPipeline = deps.getHybridPipeline();
    if (!hybridPipeline) throw new Error("HybridPipeline is not initialized.");
    const costAudit = deps.getCostAudit();
    let out: EffectiveInferenceLocality | null = null;
    let attemptSeq: number | null = null;
    return hybridPipeline.run({
      ...request,
      beforeCloudCall: (call) => {
        const loc = hybridCallLocality(call);
        const key = offMachineConsentKey(loc);
        const consented =
          (consent.given && consent.target === key) ||
          deps.offMachineConsentedTargets.has(key) ||
          (deps.getBrain()?.hasOffMachineConsent(key) ?? false);
        if (!consented) {
          const where = `${loc.provider} (${loc.host ?? loc.scope})`;
          const why = !consent.given
            ? ""
            : consent.target
              ? ` The consent sent names ${consent.target}, not this model.`
              : " The consent sent names no model.";
          throw new Error(
            `Off-machine inference consent required for ${where}.${why} Pass cloudConsent: true with cloudConsentTarget: "${key}" (RPC) once the user has agreed to this model, or allow it for the session first.`,
          );
        }
        if (costAudit) {
          attemptSeq = recordModelCallAttempt(costAudit, {
            taskId: call.taskId,
            purpose: "hybrid",
            provider: call.adapter.id,
            modelId: call.modelId ?? "default",
            locality: call.adapter.locality,
            host: loc.host,
            consent: `consent ${key} (${consent.given && consent.target === key ? "this run" : "this session"})`,
            dataKinds: ["prompt"],
          });
        }
        out = loc;
        hybridCallsOut.push(loc);
        deps.onRouteChanged?.();
      },
      onCloudOutcome: (outcome) => {
        if (out) {
          const at = hybridCallsOut.indexOf(out);
          if (at >= 0) hybridCallsOut.splice(at, 1);
          out = null;
          deps.onRouteChanged?.();
        }
        const entry = costAuditEntryForHybridOutcome(outcome);
        if (attemptSeq !== null && outcome.kind !== "blocked") {
          entry.seenSummary = `${entry.seenSummary ?? "hybrid"}; attempt #${attemptSeq}`;
        }
        attemptSeq = null;
        costAudit?.record(entry);
      },
    });
  }

  async function applyActivatedCustomBrain(
    entry: CustomBrainModelEntry | null,
    updateBrain = true,
  ): Promise<void> {
    if (!updateBrain) return;
    if (!entry) {
      if (deps.config.value.brain.startsWith("custom:")) {
        await deps.config.update({ brain: "auto" });
        await deps.getEngine()?.setChoice("auto").catch(() => undefined);
      }
      return;
    }
    if (entry.kind === "huggingface-gguf" || entry.kind === "local-gguf") {
      const choice = `custom:${entry.id}`;
      await deps.config.update({ brain: choice });
      await deps.getEngine()?.setChoice(choice).catch(() => undefined);
      return;
    }
    if (entry.kind === "enterprise-openai" && entry.baseUrl) {
      const nextInference = {
        ...deps.config.value.inference,
        provider: "openai-compatible" as const,
        baseUrl: entry.baseUrl,
        model: entry.modelId ?? entry.id,
      };
      await deps.config.update({ inference: nextInference });
      syncRoutingAndOfflineFromConfig();
    }
  }

  async function resolveCustomHfSource(
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string> {
    const raw = typeof params["source"] === "string" ? params["source"].trim() : "";
    const repoId = typeof params["repoId"] === "string" ? params["repoId"].trim() : undefined;
    const revision =
      typeof params["revision"] === "string" && params["revision"].trim()
        ? params["revision"].trim()
        : undefined;
    const file =
      typeof params["file"] === "string" && params["file"].trim()
        ? params["file"].trim()
        : undefined;
    const quant =
      typeof params["quant"] === "string" && params["quant"].trim()
        ? params["quant"].trim()
        : undefined;
    if (raw && (raw.toLowerCase().endsWith(".gguf") || raw.includes(".gguf?"))) {
      return raw;
    }
    const spec = buildHuggingFaceSourceInput({
      sourceOrRepo: raw || repoId || "",
      file,
      quant,
      revision,
    });
    if (spec.source) return spec.source;
    if (!spec.repoId) {
      throw new Error("Hugging Face repository ID or full GGUF URL is required.");
    }
    const rev = (spec.revision || "main").trim();
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(rev) || rev === "." || rev === ".." || rev.includes("..")) {
      throw new Error(`Invalid Hugging Face revision "${rev}".`);
    }
    const treeUrl = `https://huggingface.co/api/models/${spec.repoId}/tree/${rev}?recursive=1`;
    const fetched = await safeHuggingFaceFetch(treeUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal,
      fetchImpl: deps.fetchImpl,
    });
    if (!fetched.response.ok) {
      await fetched.response.body?.cancel().catch(() => undefined);
      throw new Error(
        `Failed to list Hugging Face repository "${spec.repoId}"@${rev} (HTTP ${fetched.response.status}). Supply file explicitly.`,
      );
    }
    const body = (await fetched.response.json()) as unknown;
    if (!Array.isArray(body)) {
      throw new Error(`Unexpected Hugging Face tree response for "${spec.repoId}".`);
    }
    const paths: string[] = [];
    for (const item of body) {
      if (
        item &&
        typeof item === "object" &&
        "path" in item &&
        typeof (item as { path?: unknown }).path === "string"
      ) {
        const type = (item as { type?: unknown }).type;
        if (type === undefined || type === "file") {
          paths.push((item as { path: string }).path);
        }
      }
    }
    const selected = selectGgufFromHfTree(paths, spec.quant);
    if (!selected) {
      const quantHint = spec.quant ? ` matching quant "${spec.quant}"` : "";
      throw new Error(
        `No .gguf file${quantHint} found in huggingface.co/${spec.repoId}@${rev}. Specify a .gguf file explicitly.`,
      );
    }
    return `hf://${spec.repoId}@${rev}/${selected}`;
  }

  function hasOffMachineFeaturesEnabled(): boolean {
    const cfg = deps.config.value;
    if (
      cfg.providers.openai.enabled ||
      cfg.providers.anthropic.enabled ||
      cfg.providers.gemini.enabled
    ) {
      return true;
    }
    if (cfg.inference.provider === "openai-compatible" && cfg.inference.baseUrl.trim()) {
      const checked = classifyInferenceEndpoint(cfg.inference.baseUrl);
      if (checked.ok && checked.leavesMachine) return true;
    }
    if (cfg.mcp.servers.some((s) => s.enabled !== false && s.transport !== "stdio")) {
      return true;
    }
    if (cfg.search.searxngUrl || cfg.search.braveApiKey) {
      return true;
    }
    return false;
  }

  async function probeConnectivityNow(): Promise<boolean> {
    if (!hasRoutableNetworkInterface(deps.networkInterfaces)) {
      return false;
    }
    if (deps.offlineProbe) {
      return deps.offlineProbe();
    }
    if (!hasOffMachineFeaturesEnabled()) {
      return true;
    }
    const cfg = deps.config.value;
    const targets: string[] = [];
    if (cfg.providers.openai.enabled && cfg.providers.openai.baseUrl)
      targets.push(cfg.providers.openai.baseUrl);
    if (cfg.providers.anthropic.enabled && cfg.providers.anthropic.baseUrl)
      targets.push(cfg.providers.anthropic.baseUrl);
    if (cfg.providers.gemini.enabled && cfg.providers.gemini.baseUrl)
      targets.push(cfg.providers.gemini.baseUrl);
    if (cfg.inference.provider === "openai-compatible" && cfg.inference.baseUrl)
      targets.push(cfg.inference.baseUrl);
    if (cfg.search.searxngUrl) targets.push(cfg.search.searxngUrl);
    const probeUrl = targets[0];
    if (!probeUrl) return true;
    const fetchFn = deps.fetchImpl ?? fetch;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 2500);
    timer.unref();
    try {
      await fetchFn(probeUrl, { method: "HEAD", signal: ac.signal });
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async function deferRemoteMcpWhileOffline(): Promise<void> {
    const coordinator = deps.getOfflineCoordinator();
    if (!coordinator?.isOffline()) return;
    const remote = deps.config.value.mcp.servers.filter(
      (s) => s.enabled !== false && coordinator.shouldSkipRemoteMcp(s.transport),
    );
    if (remote.length === 0) return;
    const mcpHub = deps.getMcpHub();
    for (const server of remote) {
      if (mcpHub?.getClient(server.id)) await mcpHub.unregisterServer(server.id);
    }
    await coordinator.enqueueDeferredJob({
      kind: "remote_mcp",
      payload: { servers: remote.map((s) => s.id) },
      idempotencyKey: "remote_mcp:reconnect",
    });
  }

  async function setForcedOffline(forced: boolean): Promise<OfflineState | null> {
    const offlineCoordinator = deps.getOfflineCoordinator();
    offlineCoordinator?.setForcedOffline(forced);
    await deps.config.update({ offline: { ...deps.config.value.offline, forced } });
    await offlineDeferral;
    return offlineCoordinator?.getState() ?? null;
  }

  function noteOfflineState(state: OfflineState): void {
    const was = offlineMode;
    offlineMode = state.mode;
    if (state.mode !== "offline_reduced" || was === "offline_reduced") return;
    offlineDeferral = offlineDeferral
      .then(() => deferRemoteMcpWhileOffline())
      .catch((error: unknown) => {
        deps.onError?.("offline", error);
      });
  }

  async function handleOfflineReplayJob(job: DeferredOutboxJob): Promise<boolean | "skip"> {
    if (job.kind === "remote_mcp") {
      const enabled = deps.config.value.mcp.servers.filter((s) => s.enabled !== false);
      const remote = enabled.filter((s) => s.transport !== "stdio");
      if (remote.length === 0) return true;
      const mcpHub = deps.getMcpHub();
      if (!mcpHub) return "skip";
      const { errors } = await mcpHub.syncServers(deps.activeMcpServers());
      return remote.every((s) => errors[s.id] === undefined);
    }
    if (job.kind === "cloud_sync") {
      if (deps.config.value.wave2.lanPeers.length === 0) {
        return "skip";
      }
      const res = await deps.syncWithPairedPeers();
      return res.syncedPeers > 0;
    }
    return "skip";
  }

  function recallModelStatus(): RecallModelStatus {
    const embedder = deps.getRecall()?.embedder;
    const local = embedder instanceof LocalEmbedder ? embedder : null;
    const state: EmbedderStatus = embedder?.status?.() ?? "unavailable";
    const downloadAllowed = deps.config.value.helperModels.recall;
    const usual =
      state === "ready"
        ? "Notes are found by meaning."
        : state === "downloading"
          ? "The recall model is loading (the first time, downloading); notes are found by their words meanwhile."
          : state === "not-downloaded"
            ? `The recall model is not on this computer and has not been allowed to download, so notes are found by their words only. Allow it (about ${RECALL_MODEL_SIZE_MB} MB from Hugging Face) with \`astra models recall download\` or in Settings.`
            : downloadAllowed
              ? "The recall model is not loaded yet; it loads (or downloads) the next time she looks something up."
              : "The recall model is on this computer and loads the next time she looks something up.";
    const failure = state === "unavailable" ? (embedder?.lastFailure?.() ?? null) : null;
    const detail =
      failure === null
        ? usual
        : `The recall model could not be loaded (${failure}), so notes are found by their words. Try again with \`astra models recall download\` or in Settings.`;
    return {
      model: RECALL_MODEL_NAME,
      sizeMb: RECALL_MODEL_SIZE_MB,
      downloadAllowed,
      onDisk: local?.isOnDisk() ?? false,
      state,
      matching: state === "ready" ? "meaning" : "words",
      detail,
    };
  }

  async function allowRecallModelDownload(
    options: { wait?: boolean } = {},
  ): Promise<RecallModelStatus> {
    await deps.config.update({
      helperModels: { ...deps.config.value.helperModels, recall: true },
    });
    const fetching = fetchRecallModel();
    if (options.wait) {
      try {
        await fetching;
      } catch (error) {
        return {
          ...recallModelStatus(),
          detail: `Downloading the recall model failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    } else {
      fetching.catch((error: unknown) => {
        console.warn("[recall] could not fetch the recall model:", error);
      });
    }
    return recallModelStatus();
  }

  function helperModelStatus(): HelperModelStatus[] {
    const dirs = helperModelDirs();
    const allowed = deps.config.value.helperModels;
    return HELPER_MODEL_KEYS.map((key) =>
      describeHelperModel(key, allowed[key] === true, dirs, helperProgress(key)),
    );
  }

  async function allowHelperModelDownload(
    keys: readonly HelperModelKey[],
    options: { wait?: boolean } = {},
  ): Promise<HelperModelStatus[]> {
    const wanted = [...new Set(keys)];
    if (wanted.length === 0) return helperModelStatus();
    await deps.config.update({
      helperModels: {
        ...deps.config.value.helperModels,
        ...Object.fromEntries(wanted.map((key) => [key, true])),
      },
    });
    const hub = helperModelDirs().hub;
    const runs = wanted
      .filter((key) => helperDownloads.get(key)?.downloading !== true)
      .map((key) => {
        helperDownloads.set(key, { downloading: true, failure: null });
        const run = key === "recall" ? fetchRecallModel() : downloadHelperModel(key, hub);
        return run.then(
          () => {
            helperDownloads.set(key, { downloading: false, failure: null });
          },
          (error: unknown) => {
            const failure = error instanceof Error ? error.message : String(error);
            helperDownloads.set(key, { downloading: false, failure });
            console.warn(`[models] could not fetch ${HELPER_MODELS[key].name}:`, error);
          },
        );
      });
    if (options.wait) await Promise.all(runs);
    return helperModelStatus();
  }

  function noteHelperModelsNeeded(what: string, keys: readonly HelperModelKey[]): void {
    const raised = deps.config.value.alertsRaised;
    const fresh = keys.filter(
      (key) => !helperNoticesShown.has(key) && raised[`helper-model:${key}`] === undefined,
    );
    if (fresh.length === 0) return;
    const now = Date.now();
    for (const key of fresh) helperNoticesShown.add(key);
    void deps.config
      .update({
        alertsRaised: {
          ...deps.config.value.alertsRaised,
          ...Object.fromEntries(fresh.map((key) => [`helper-model:${key}`, now])),
        },
      })
      .catch(() => undefined);
    const megabytes = fresh.reduce((sum, key) => sum + helperModelSizeMb(key), 0);
    const names = fresh.map((key) => HELPER_MODELS[key].name).join(" and ");
    deps.showNotice(
      `${what} needs a one-time download of ${aboutSize(megabytes)} from Hugging Face ` +
        `(${names}). Allow it in Settings under "Helper models", or run ` +
        `\`${helperDownloadCommand(fresh)}\`.`,
    );
  }

  function buildRpcHandlers(): Record<string, DaemonRpcHandler> {
    return {
      [CUSTOM_BRAIN_RPC_METHODS.list]: () => {
        const customBrainManager = deps.getCustomBrainManager();
        if (!customBrainManager) {
          return {
            activeCustomBrainId: deps.config.value.customBrain.activeCustomBrainId,
            models: [],
          };
        }
        return customBrainManager.list();
      },
      [CUSTOM_BRAIN_RPC_METHODS.inspectHf]: async (params, ctx) => {
        const customBrainManager = deps.getCustomBrainManager();
        if (!customBrainManager) {
          throw new Error("CustomBrainModelManager is not initialized.");
        }
        const source = await resolveCustomHfSource(params, ctx.signal);
        const expectedSha256 =
          typeof params["expectedSha256"] === "string" && params["expectedSha256"].trim()
            ? params["expectedSha256"].trim()
            : undefined;
        return customBrainManager.inspectHf({
          source,
          ...(expectedSha256 ? { expectedSha256 } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
      },
      [CUSTOM_BRAIN_RPC_METHODS.importHf]: async (params, ctx) => {
        const customBrainManager = deps.getCustomBrainManager();
        if (!customBrainManager) {
          throw new Error("CustomBrainModelManager is not initialized.");
        }
        if (params["userConsented"] !== true) {
          throw new Error(
            "Explicit user consent is required before downloading a custom Hugging Face model (inspectHf first, then pass userConsented: true).",
          );
        }
        const source = await resolveCustomHfSource(params, ctx.signal);
        const expectedShardSha256s =
          params["expectedShardSha256s"] &&
          typeof params["expectedShardSha256s"] === "object" &&
          !Array.isArray(params["expectedShardSha256s"])
            ? (params["expectedShardSha256s"] as Record<string, string>)
            : undefined;
        const ipcServer = deps.getIpcServer();
        const entry = await customBrainManager.importHf({
          source,
          userConsented: true,
          ...(typeof params["id"] === "string" && params["id"].trim()
            ? { id: params["id"].trim() }
            : {}),
          ...(typeof params["label"] === "string" && params["label"].trim()
            ? { label: params["label"].trim() }
            : {}),
          ...(typeof params["expectedSha256"] === "string" && params["expectedSha256"].trim()
            ? { expectedSha256: params["expectedSha256"].trim() }
            : {}),
          ...(expectedShardSha256s ? { expectedShardSha256s } : {}),
          ...(typeof params["verifyLfsEtag"] === "boolean"
            ? { verifyLfsEtag: params["verifyLfsEtag"] }
            : {}),
          ...(typeof params["activate"] === "boolean" ? { activate: params["activate"] } : {}),
          ...(typeof params["cleanupPartialOnAbort"] === "boolean"
            ? { cleanupPartialOnAbort: params["cleanupPartialOnAbort"] }
            : {}),
          ...(typeof params["notes"] === "string" && params["notes"].trim()
            ? { notes: params["notes"].trim() }
            : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          onProgress: (progress) => {
            ctx.emitEvent("models:custom:progress", progress);
            ipcServer?.broadcastEvent("models:custom:progress", progress);
          },
        });
        if (params["activate"] === true) {
          await applyActivatedCustomBrain(entry);
        }
        ipcServer?.broadcastEvent("config:changed", { keys: ["customBrain"] });
        ipcServer?.broadcastEvent("presence:changed", {});
        return { entry };
      },
      [CUSTOM_BRAIN_RPC_METHODS.remove]: async (params) => {
        const customBrainManager = deps.getCustomBrainManager();
        if (!customBrainManager) {
          throw new Error("CustomBrainModelManager is not initialized.");
        }
        const id = typeof params["id"] === "string" ? params["id"].trim() : "";
        if (!id) throw new Error('models.custom.remove requires "id".');
        const wasActive = deps.config.value.customBrain.activeCustomBrainId === id;
        const result = await customBrainManager.remove(id, {
          deleteFiles: params["deleteFiles"] === true,
        });
        if (result.removed && wasActive) {
          await applyActivatedCustomBrain(null);
        }
        const ipcServer = deps.getIpcServer();
        ipcServer?.broadcastEvent("config:changed", { keys: ["customBrain"] });
        ipcServer?.broadcastEvent("presence:changed", {});
        return result;
      },
      [CUSTOM_BRAIN_RPC_METHODS.bindLocal]: async (params) => {
        const customBrainManager = deps.getCustomBrainManager();
        if (!customBrainManager) {
          throw new Error("CustomBrainModelManager is not initialized.");
        }
        const filePath = typeof params["filePath"] === "string" ? params["filePath"].trim() : "";
        if (!filePath) throw new Error('models.custom.bindLocal requires "filePath".');
        const entry = await customBrainManager.bindLocalGguf({
          filePath,
          ...(typeof params["id"] === "string" && params["id"].trim()
            ? { id: params["id"].trim() }
            : {}),
          ...(typeof params["label"] === "string" && params["label"].trim()
            ? { label: params["label"].trim() }
            : {}),
          ...(typeof params["expectedSha256"] === "string" && params["expectedSha256"].trim()
            ? { expectedSha256: params["expectedSha256"].trim() }
            : {}),
          ...(typeof params["activate"] === "boolean" ? { activate: params["activate"] } : {}),
          ...(typeof params["notes"] === "string" && params["notes"].trim()
            ? { notes: params["notes"].trim() }
            : {}),
        });
        if (params["activate"] === true) {
          await applyActivatedCustomBrain(entry);
        }
        const ipcServer = deps.getIpcServer();
        ipcServer?.broadcastEvent("config:changed", { keys: ["customBrain"] });
        ipcServer?.broadcastEvent("presence:changed", {});
        return { entry };
      },
      [CUSTOM_BRAIN_RPC_METHODS.bindEndpoint]: async (params) => {
        const customBrainManager = deps.getCustomBrainManager();
        if (!customBrainManager) {
          throw new Error("CustomBrainModelManager is not initialized.");
        }
        const baseUrl = typeof params["baseUrl"] === "string" ? params["baseUrl"].trim() : "";
        const modelId = typeof params["modelId"] === "string" ? params["modelId"].trim() : "";
        if (!baseUrl || !modelId) {
          throw new Error('models.custom.bindEndpoint requires "baseUrl" and "modelId".');
        }
        let notes = typeof params["notes"] === "string" ? params["notes"].trim() : "";
        if (typeof params["apiKeyEnv"] === "string" && params["apiKeyEnv"].trim() !== "") {
          const envVar = params["apiKeyEnv"].trim();
          if (!isSafeEnvVarName(envVar)) {
            throw new Error(
              `Invalid apiKeyEnv "${envVar}": must be an environment variable name (A-Z, 0-9, _), never a raw secret key.`,
            );
          }
          const tag = `API key env: ${envVar}`;
          notes = notes ? `${notes} | ${tag}` : tag;
        }
        const entry = await customBrainManager.bindEnterpriseEndpoint({
          baseUrl,
          modelId,
          ...(typeof params["id"] === "string" && params["id"].trim()
            ? { id: params["id"].trim() }
            : {}),
          ...(typeof params["label"] === "string" && params["label"].trim()
            ? { label: params["label"].trim() }
            : {}),
          ...(typeof params["recommendedMinVramGb"] === "number" &&
          Number.isFinite(params["recommendedMinVramGb"])
            ? { recommendedMinVramGb: params["recommendedMinVramGb"] }
            : {}),
          ...(typeof params["activate"] === "boolean" ? { activate: params["activate"] } : {}),
          ...(notes ? { notes } : {}),
        });
        if (params["activate"] === true) {
          await applyActivatedCustomBrain(entry);
        }
        const locality = classifyEndpointLocality(entry.baseUrl ?? baseUrl);
        const ipcServer = deps.getIpcServer();
        ipcServer?.broadcastEvent("config:changed", { keys: ["customBrain"] });
        ipcServer?.broadcastEvent("presence:changed", {});
        return { entry, locality };
      },
      [CUSTOM_BRAIN_RPC_METHODS.setActive]: async (params) => {
        const customBrainManager = deps.getCustomBrainManager();
        if (!customBrainManager) {
          throw new Error("CustomBrainModelManager is not initialized.");
        }
        const rawId = params["id"];
        const id =
          rawId === null || rawId === undefined
            ? null
            : typeof rawId === "string" && rawId.trim()
              ? rawId.trim()
              : null;
        const entry = await customBrainManager.setActive(id);
        await applyActivatedCustomBrain(entry, params["updateBrain"] !== false);
        const ipcServer = deps.getIpcServer();
        ipcServer?.broadcastEvent("config:changed", { keys: ["customBrain", "brain"] });
        ipcServer?.broadcastEvent("presence:changed", {});
        return {
          activeCustomBrainId: entry?.id ?? null,
          entry,
        };
      },
      [CUSTOM_BRAIN_RPC_METHODS.recommendProfile]: async (params) => {
        const governor = deps.getResourceGovernor();
        if (!governor) {
          throw new Error("ResourceGovernor is not initialized.");
        }
        const requestedProfile = isVramBudgetProfileSetting(params["vramBudgetProfile"])
          ? params["vramBudgetProfile"]
          : undefined;
        const requestedCpuCap =
          typeof params["cpuRamCapMb"] === "number" &&
          Number.isFinite(params["cpuRamCapMb"]) &&
          params["cpuRamCapMb"] >= 0
            ? Math.trunc(params["cpuRamCapMb"])
            : undefined;
        if (params["apply"] === true) {
          const nextProfile = requestedProfile ?? deps.config.value.hardware.vramBudgetProfile;
          const nextCpuCap = requestedCpuCap ?? deps.config.value.hardware.cpuRamCapMb;
          await deps.config.update({
            hardware: {
              vramBudgetProfile: nextProfile,
              cpuRamCapMb: nextCpuCap,
            },
          });
          governor.setVramBudgetProfile(() => deps.config.value.hardware.vramBudgetProfile);
          const ipcServer = deps.getIpcServer();
          ipcServer?.broadcastEvent("config:changed", { keys: ["hardware"] });
          ipcServer?.broadcastEvent("presence:changed", {});
        }
        const configuredProfile = deps.config.value.hardware.vramBudgetProfile;
        const configuredCpuRamCapMb = deps.config.value.hardware.cpuRamCapMb;
        const recommendation = governor.recommendProfile(requestedProfile);
        const snapshot = governor.getSnapshot();
        return {
          configuredProfile,
          configuredCpuRamCapMb,
          recommendation,
          snapshot,
        };
      },
      "cloudProfileCard.get": () => deps.getCloudProfileCard()?.getState() ?? null,
      "cloudProfileCard.preview": () => deps.getCloudProfileCard()?.previewForCloud() ?? null,
      "cloudProfileCard.set": async (params) => {
        const card = deps.getCloudProfileCard();
        if (!card) throw new Error("CloudProfileCardStore is not initialized.");
        if (card.isLocked()) {
          throw new Error(
            "Encrypted storage is locked; Cloud Profile Card cannot be modified until unlocked.",
          );
        }
        if (params["source"] !== undefined && params["source"] !== "manual_owner_input") {
          throw new Error('CloudProfileCard only accepts explicit "manual_owner_input".');
        }
        const rawFields =
          params["fields"] && typeof params["fields"] === "object" && !Array.isArray(params["fields"])
            ? (params["fields"] as Record<string, unknown>)
            : params;
        const input: Partial<CloudProfileCardFields> & { enabled?: boolean } = {};
        if (typeof params["enabled"] === "boolean") input.enabled = params["enabled"];
        if (typeof rawFields["displayName"] === "string")
          input.displayName = rawFields["displayName"];
        if (typeof rawFields["tonePreferences"] === "string") {
          input.tonePreferences = rawFields["tonePreferences"];
        }
        if (typeof rawFields["displayPreferences"] === "string") {
          input.displayPreferences = rawFields["displayPreferences"];
        }
        if (typeof rawFields["staticBio"] === "string") input.staticBio = rawFields["staticBio"];
        const state = await card.setCard(input, { source: "manual_owner_input" });
        return { state, preview: card.previewForCloud() };
      },
      "cloudProfileCard.clear": async () => {
        const card = deps.getCloudProfileCard();
        if (!card) throw new Error("CloudProfileCardStore is not initialized.");
        if (card.isLocked()) {
          throw new Error(
            "Encrypted storage is locked; Cloud Profile Card cannot be cleared until unlocked.",
          );
        }
        const state = await card.clear({ source: "manual_owner_input" });
        return { state, preview: card.previewForCloud() };
      },
      "routing.getSessionConsent": (params) => {
        const taskId =
          typeof params["taskId"] === "string" ? params["taskId"].trim() || undefined : undefined;
        const modelOverride =
          typeof params["modelOverride"] === "string"
            ? params["modelOverride"].trim() || undefined
            : undefined;
        return getOffMachineConsentState(taskId, modelOverride);
      },
      "routing.grantSessionConsent": (params) => {
        const targetKey = typeof params["targetKey"] === "string" ? params["targetKey"] : undefined;
        const key = grantOffMachineSessionConsent(targetKey);
        return { ok: true, grantedKey: key };
      },
      "model.list": () => {
        return deps.getModelRouter()?.listCatalog() ?? {
          cloud: [],
          registeredProviders: [],
          bindings: [],
        };
      },
      "model.bindTask": async (params) => {
        const modelRouter = deps.getModelRouter();
        if (!modelRouter) throw new Error("ModelRouter is not initialized.");
        const taskId =
          typeof params["taskId"] === "string" && params["taskId"].trim()
            ? params["taskId"].trim()
            : "default";
        const provider =
          typeof params["provider"] === "string" ? params["provider"].trim() : "local-llama";
        if (!isValidProviderKind(provider)) {
          throw new Error(
            `Invalid provider "${provider}": must be one of ${VALID_PROVIDER_KINDS.join(", ")}.`,
          );
        }
        const modelId = typeof params["modelId"] === "string" ? params["modelId"] : "auto";

        let baseUrl: string | undefined;
        if (params["baseUrl"] !== undefined) {
          if (typeof params["baseUrl"] !== "string") {
            throw new Error("Invalid baseUrl: expected a string.");
          }
          const trimmedBaseUrl = params["baseUrl"].trim();
          if (trimmedBaseUrl.length > 0) {
            if (provider === "mlx") {
              validateLocalMlxUrl(trimmedBaseUrl);
            } else {
              validateProviderEndpointUrl(trimmedBaseUrl, trimmedBaseUrl);
            }
            baseUrl = trimmedBaseUrl;
          }
        }

        let preset: OpenAiServerPreset | undefined;
        if (params["preset"] !== undefined) {
          if (
            typeof params["preset"] !== "string" ||
            !isValidOpenAiPreset(params["preset"].trim())
          ) {
            throw new Error(
              `Invalid preset "${String(params["preset"])}": must be one of ${VALID_OPENAI_PRESETS.join(", ")}.`,
            );
          }
          preset = params["preset"].trim() as OpenAiServerPreset;
        }

        const bindingInput = {
          taskId,
          provider,
          modelId,
          ...(baseUrl ? { baseUrl } : {}),
          ...(preset ? { preset } : {}),
        };
        const engine = deps.getEngine();
        const binding =
          (engine ? engine.bindTaskModel(bindingInput) : null) ??
          modelRouter.bindTask(bindingInput);
        const nextBindings = {
          ...deps.config.value.routing.bindings,
          [taskId]: {
            provider: binding.provider,
            modelId: binding.modelId,
            ...(binding.baseUrl ? { baseUrl: binding.baseUrl } : {}),
            ...(binding.preset ? { preset: binding.preset } : {}),
          },
        };
        await deps.config.update({
          routing: { ...deps.config.value.routing, bindings: nextBindings },
        });
        deps.onRouteChanged?.();
        return binding;
      },
      "model.unbindTask": async (params) => {
        const taskId = typeof params["taskId"] === "string" ? params["taskId"].trim() : "";
        if (!taskId) return { removed: false };
        const engine = deps.getEngine();
        const removed = engine
          ? engine.unbindTaskModel(taskId)
          : (deps.getModelRouter()?.unbindTask(taskId) ?? false);
        const copy = Object.fromEntries(
          Object.entries(deps.config.value.routing.bindings).filter(([k]) => k !== taskId),
        );
        await deps.config.update({ routing: { ...deps.config.value.routing, bindings: copy } });
        deps.onRouteChanged?.();
        return { removed };
      },
      "model.recall.status": () => recallModelStatus(),
      "model.recall.allow": () => allowRecallModelDownload(),
      "model.helper.status": () => ({ models: helperModelStatus() }),
      "model.helper.allow": async (params) => {
        const asked: unknown[] = Array.isArray(params["models"]) ? params["models"] : [];
        const keys = asked.filter(isHelperModelKey);
        if (keys.length === 0 || keys.length !== asked.length) {
          throw new Error(
            `model.helper.allow needs "models": one or more of ${HELPER_MODEL_KEYS.join(", ")}.`,
          );
        }
        return { models: await allowHelperModelDownload(keys) };
      },
      "routing.getPolicy": () => ({
        rules: deps.getDataRoutingPolicy()?.getRules() ?? [],
      }),
      "routing.setPolicy": async (params) => {
        const dataRoutingPolicy = deps.getDataRoutingPolicy();
        if (!dataRoutingPolicy) throw new Error("DataRoutingPolicy is not initialized.");
        if (params["preserveLockedDefaults"] === false) {
          throw new Error("Locked default routing rules cannot be disabled.");
        }
        const rawRules = Array.isArray(params["rules"])
          ? (params["rules"] as DataRoutingRule[])
          : [];
        for (const r of rawRules) {
          if (
            !r ||
            typeof r.id !== "string" ||
            !r.id.trim() ||
            !isValidRoutingMode(String(r.mode))
          ) {
            throw new Error("Invalid routing rule entry.");
          }
        }
        dataRoutingPolicy.setRules(rawRules, true);
        const persistable = dataRoutingPolicy
          .getRules()
          .filter((r) => !isLockedDefaultRuleId(r.id))
          .map((r) => ({
            id: r.id,
            priority: r.priority,
            ...(r.pathGlobs ? { pathGlobs: r.pathGlobs } : {}),
            ...(r.appNames ? { appNames: r.appNames } : {}),
            ...(r.dataKinds ? { dataKinds: r.dataKinds } : {}),
            mode: r.mode,
            ...(r.reason ? { reason: r.reason } : {}),
          }));
        await deps.config.update({
          routing: { ...deps.config.value.routing, rules: persistable },
        });
        return { rules: dataRoutingPolicy.getRules() };
      },
      "offline.getState": () => deps.getOfflineCoordinator()?.getState() ?? null,
      "offline.setForced": (params) => setForcedOffline(params["forced"] === true),
      "offline.check": async () => {
        const offlineCoordinator = deps.getOfflineCoordinator();
        if (!offlineCoordinator) return null;
        return offlineCoordinator.checkConnectivity({ forceProbe: true });
      },
      "offline.setAutoDetect": async (params) => {
        const autoDetect = params["autoDetect"] === true;
        const state = deps.getOfflineCoordinator()?.setAutoDetect(autoDetect) ?? null;
        await deps.config.update({
          offline: { ...deps.config.value.offline, autoDetect },
        });
        deps.syncOfflineTimer();
        return state;
      },
      "offline.replayOutbox": async () => {
        const offlineCoordinator = deps.getOfflineCoordinator();
        if (!offlineCoordinator) {
          return { replayed: 0, failed: 0, remaining: 0, skippedOffline: false };
        }
        return offlineCoordinator.replayOutbox();
      },
      "hybrid.run": async (params) => {
        if (!deps.getHybridPipeline()) {
          throw new Error("HybridPipeline is not initialized.");
        }
        const query = typeof params["query"] === "string" ? params["query"].trim() : "";
        if (!query) throw new Error('hybrid.run requires a non-empty "query".');
        const taskId =
          typeof params["taskId"] === "string" && params["taskId"].trim()
            ? params["taskId"].trim()
            : "default";
        const request: HybridPipelineRequest = {
          query,
          taskId,
          ...(Array.isArray(params["taskPaths"])
            ? { taskPaths: params["taskPaths"].filter((p): p is string => typeof p === "string") }
            : {}),
          ...(Array.isArray(params["taskApps"])
            ? { taskApps: params["taskApps"].filter((a): a is string => typeof a === "string") }
            : {}),
          ...(Array.isArray(params["taskUrls"])
            ? { taskUrls: params["taskUrls"].filter((u): u is string => typeof u === "string") }
            : {}),
          ...(Array.isArray(params["taskTitles"])
            ? { taskTitles: params["taskTitles"].filter((t): t is string => typeof t === "string") }
            : {}),
          ...(Array.isArray(params["taskDataKinds"])
            ? {
                taskDataKinds: params["taskDataKinds"].filter(
                  (k): k is string => typeof k === "string",
                ),
              }
            : {}),
          ...(typeof params["useVault"] === "boolean" ? { useVault: params["useVault"] } : {}),
          ...(typeof params["useRecall"] === "boolean" ? { useRecall: params["useRecall"] } : {}),
          ...(typeof params["useScreen"] === "boolean" ? { useScreen: params["useScreen"] } : {}),
          ...(typeof params["maxItemsForBrief"] === "number"
            ? { maxItemsForBrief: params["maxItemsForBrief"] }
            : {}),
        };
        const consentTarget =
          typeof params["cloudConsentTarget"] === "string"
            ? params["cloudConsentTarget"].trim()
            : "";
        return runHybrid(request, {
          given: params["cloudConsent"] === true,
          target: consentTarget || null,
        });
      },
      "sdft.status": async () => {
        const mgr = getSdftEpochManager();
        const [active, epochs] = await Promise.all([mgr.getActiveEpoch(), mgr.listEpochs()]);
        return {
          optInDefault: false,
          activeEpochId: active?.epochId ?? null,
          activeEpoch: active,
          epochCount: epochs.length,
          epochs,
        };
      },
      "sdft.evaluateGate": (params) => {
        const state: SdftOvernightGateState = {
          enabled: params["enabled"] === true,
          localOnly: params["localOnly"] !== false,
          inferenceLocalityLeavesMachine:
            params["inferenceLocalityLeavesMachine"] === true ||
            getEffectiveInferenceLocality().leavesMachine,
          handsOff: deps.config.value.handsOff === true || params["handsOff"] === true,
          userAway: params["userAway"] === true,
          gameActive:
            params["gameActive"] === true ||
            (deps.getGameWatch()?.current()?.game ?? null) !== null,
          conversationActive: params["conversationActive"] === true,
          onAcPower: params["onAcPower"] === true,
          totalVramGb: typeof params["totalVramGb"] === "number" ? params["totalVramGb"] : 0,
          gpuTempC: typeof params["gpuTempC"] === "number" ? params["gpuTempC"] : null,
          gpuBusyPercent:
            typeof params["gpuBusyPercent"] === "number" ? params["gpuBusyPercent"] : null,
          taintCleanSampleCount:
            typeof params["taintCleanSampleCount"] === "number"
              ? params["taintCleanSampleCount"]
              : 0,
          ...(typeof params["minSamples"] === "number"
            ? { minSamples: params["minSamples"] }
            : {}),
        };
        return canRunOvernightSdft(state);
      },
      "sdft.rollback": async (params) => {
        const mgr = getSdftEpochManager();
        const target =
          params["epochId"] === null
            ? null
            : typeof params["epochId"] === "string" && params["epochId"].trim()
              ? params["epochId"].trim()
              : undefined;
        return mgr.rollback(target);
      },
    };
  }

  function stopUnloadWait(): void {
    if (unloadWait !== null) clearTimeout(unloadWait);
    unloadWait = null;
  }

  /**
   * Her built-in model, loaded (or loading) while it stood in, makes room for the server: at once
   * when no reply is running, and the returned promise ends once it is gone; else once the running
   * reply ends (checked each second, up to ten minutes). A reply is never cut off, and a hold that
   * starts again, or no server to make room for, keeps the model.
   */
  function unloadBuiltInForServer(engine: LocalEngine, waitedMs = 0): Promise<void> {
    unloadWait = null;
    if (builtInEngineHeld || managedLlamaServer === null) return Promise.resolve();
    if (!engine.isLocalModelLoadingOrLoaded()) return Promise.resolve();
    if (deps.getBrain()?.isTurnActive() !== true) {
      return engine
        .unload()
        .catch((error: unknown) => deps.onError?.("built-in-engine-unload", error));
    }
    if (waitedMs < BUILT_IN_UNLOAD_WAIT_MS) {
      unloadWait = setTimeout(
        () => void unloadBuiltInForServer(engine, waitedMs + BUILT_IN_UNLOAD_STEP_MS),
        BUILT_IN_UNLOAD_STEP_MS,
      );
      unloadWait.unref?.();
    }
    return Promise.resolve();
  }

  /**
   * G23: her replies go to the built-in engine (true) in place of the managed server, which is
   * stopped first, or back to the server (false), once her built-in model is off the card when no
   * reply is running. Her next reply opens a fresh session on the engine now answering: a session
   * kept from the other engine is never reused, and one a reply is using now is never disposed.
   */
  async function setBuiltInEngineHold(held: boolean): Promise<void> {
    if (held === builtInEngineHeld) return;
    const engine = deps.getEngine();
    if (!engine || !deps.getModelRouter()) {
      throw new Error("Her engine is not running, so her replies cannot be moved.");
    }
    stopUnloadWait();
    builtInEngineHeld = held;
    try {
      registerProvidersFromConfig(deps.config.value);
    } catch (error) {
      // Left as it was, so a later call makes the move again.
      builtInEngineHeld = !held;
      try {
        registerProvidersFromConfig(deps.config.value);
      } catch {
        // The next change of his settings registers them again.
      }
      throw error;
    }
    engine.routeMoved();
    if (held) {
      // The server's model leaves the graphics card before hers loads.
      await serverLeaving;
      return;
    }
    await unloadBuiltInForServer(engine);
  }

  /** The server binary the managed server would run now, held or not; null with no server. */
  function managedServerBinary(): string | null {
    const choice = managedServerChoice(deps.config.value);
    return choice.useManaged ? choice.binaryPath : null;
  }

  async function disposeManagedLlamaServer(): Promise<void> {
    stopUnloadWait();
    await managedLlamaServer?.dispose().catch(() => undefined);
    managedLlamaServer = null;
    if (rpcTunnelManager) {
      const prevRpc = rpcTunnelManager;
      rpcTunnelManager = null;
      await prevRpc.killAll("dispose").catch(() => undefined);
    }
  }

  return {
    getManagedLlamaServer: () => managedLlamaServer,
    getRpcTunnelManager: () => rpcTunnelManager,
    disposeManagedLlamaServer,
    registerProvidersFromConfig,
    setBuiltInEngineHold,
    isBuiltInEngineHeld: () => builtInEngineHeld,
    managedServerBinary,
    getEffectiveInferenceLocality,
    routeLocality,
    boundLocality,
    describeModelOverrideLocality,
    grantOffMachineSessionConsent,
    clearOffMachineSessionConsent,
    getOffMachineConsentState,
    bindFromConfig,
    syncPhase2RoutingFromConfig,
    syncRoutingAndOfflineFromConfig,
    hybridCloudTarget,
    hybridCallLocality,
    runHybrid,
    applyActivatedCustomBrain,
    resolveCustomHfSource,
    hasOffMachineFeaturesEnabled,
    probeConnectivityNow,
    setForcedOffline,
    noteOfflineState,
    awaitOfflineDeferral: () => offlineDeferral,
    deferRemoteMcpWhileOffline,
    handleOfflineReplayJob,
    mayDownloadHelper,
    recallModelStatus,
    allowRecallModelDownload,
    helperModelStatus,
    allowHelperModelDownload,
    noteHelperModelsNeeded,
    getSdftEpochManager,
    buildRpcHandlers,
  };
}
