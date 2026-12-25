import { join } from "node:path";
import type { Brain, TurnModelOverride } from "../../core/brain.ts";
import { brainFileForServer, checkBrainFile } from "../../core/brainFile.ts";
import type { CascadeEscalationTarget } from "../../core/cascade.ts";
import type { CloudProfileCardStore } from "../../core/cloudProfileCard.ts";
import type { Config, ConfigStore } from "../../core/config.ts";
import type { CostAuditLog } from "../../core/costAudit.ts";
import {
  safeHuggingFaceFetch,
  type CustomBrainModelEntry,
  type CustomBrainModelManager,
} from "../../core/customBrainModel.ts";
import type { DataRoutingPolicy } from "../../core/dataRoutingPolicy.ts";
import {
  LocalEmbedder,
  RECALL_MODEL_NAME,
  RECALL_MODEL_SIZE_MB,
  type EmbedderStatus,
} from "../../core/embedder.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { LocalEngine } from "../../core/engine.ts";
import { isGameOnOrStarting, type GameWatch } from "../../core/gameWatch.ts";
import { downloadHelperModel } from "../../core/helperModelDownload.ts";
import {
  aboutSize,
  describeHelperModel,
  HELPER_MODEL_KEYS,
  HELPER_MODELS,
  helperDownloadCommand,
  helperModelSizeMb,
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
import {
  LlamaRpcDistributedFabric,
  LlamaRpcTunnelManager,
} from "../../core/llamaRpcTunnel.ts";
import {
  DEFAULT_PARALLEL_SLOTS,
  extractExtendedManagedLlamaConfig,
  ManagedLlamaServerBackend,
  resolveManagedLlamaAutoConfig,
} from "../../core/llamaServerBackend.ts";
import { BRAIN_MODELS } from "../../core/models.ts";
import {
  resolveConfiguredSdftBaseModel,
  resolveSdftLoraSpecForBaseModel,
  SdftEpochManager,
} from "../../core/sdftEpochManager.ts";
import { findLlamaServerBinary } from "../../core/visionSidecar.ts";
import type { McpHub, McpServerConfig } from "../../core/mcpClient.ts";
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
  type ProviderAdapter,
} from "../../core/providers/index.ts";
import type { ProjectLoraAdapterManager } from "../../core/projectLoraAdapters.ts";
import type { Recall } from "../../core/recall.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import {
  buildHuggingFaceSourceInput,
  selectGgufFromHfTree,
} from "../../shared/customBrainIpc.ts";
import type { DaemonIpcServer, DaemonRpcHandler } from "../ipcServer.ts";
import { createBuiltInEngineHold } from "./builtInEngineHold.ts";
import { buildCloudCascadeRpcHandlers } from "./cloudCascadeRpc.ts";
import { createFasterReplies } from "./fasterReplies.ts";
import { isValidProviderKind } from "./providerChoices.ts";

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
  /** Resolves once the card and the memory were read, or after a short wait. */
  waitForHardwareProfile?: () => Promise<void>;
  getGameWatch: () => GameWatch | null;
  getRecall: () => Recall | null;
  getMcpHub: () => McpHub | null;
  getCostAudit: () => CostAuditLog | null;
  getIpcServer: () => DaemonIpcServer | null;
  getProjectLoraAdapters?: () => ProjectLoraAdapterManager | null;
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
  getDistributedFabric(): LlamaRpcDistributedFabric | null;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

export function createCloudCascadeHandlers(
  deps: CloudCascadeHandlerDeps,
): CloudCascadeController {
  let managedLlamaServer: ManagedLlamaServerBackend | null = null;
  let rpcTunnelManager: LlamaRpcTunnelManager | null = null;
  /** The last server let go: a hold waits for it, so one model is on the graphics card. */
  let serverLeaving: Promise<void> = Promise.resolve();
  const engineHold = createBuiltInEngineHold({
    getEngine: () => deps.getEngine(),
    routerReady: () => deps.getModelRouter() !== null,
    isTurnActive: () => deps.getBrain()?.isTurnActive() === true,
    register: () => registerProvidersFromConfig(deps.config.value),
    serverLeaving: () => serverLeaving,
    serverBuilt: () => managedLlamaServer !== null,
    onError: (source, error) => deps.onError?.(source, error),
  });
  let distributedFabric: LlamaRpcDistributedFabric | null = null;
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
  const resolveBase = () => {
    const cfg = deps.config.value;
    const managed = cfg.inference.managedLlamaServer;
    const brainMeta = BRAIN_MODELS[cfg.brain as keyof typeof BRAIN_MODELS];
    return resolveConfiguredSdftBaseModel({
      managedModelPath: managed?.modelPath,
      managedModelId: managed?.modelId,
      brain: cfg.brain,
      brainModelFileName: brainMeta?.fileName ?? null,
      modelsDirPath: modelsDir(deps.dataPath),
      customBrainModels: cfg.customBrain.models,
    });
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

  function gameRunning(): boolean {
    return isGameOnOrStarting(deps.getGameWatch());
  }

  function serverBrainFile(cfg: Config): string | null {
    return brainFileForServer({
      choice: cfg.brain,
      modelsDir: modelsDir(deps.dataPath),
      hardware: deps.getResourceGovernor()?.currentHardware() ?? null,
      vramBudget: cfg.hardware.vramBudgetProfile,
      gameRunning: gameRunning(),
    });
  }

  /**
   * Whether these settings put her replies on the managed server, and the binary it would run:
   * found the way the server finds its own, so the hold fingerprints the file that is started.
   */
  function managedServerChoice(cfg: Config): {
    useManaged: boolean;
    binaryPath: string | null;
    modelPath: string | null;
  } {
    const managedCfg = cfg.inference.managedLlamaServer;
    const binaryPath = findLlamaServerBinary(managedCfg?.binaryPath, extraManagedBinDirs);
    const autoDecision = resolveManagedLlamaAutoConfig({
      localEngine: cfg.inference.localEngine,
      managedEnabled: managedCfg?.enabled,
      configuredModelPath: managedCfg?.modelPath,
      activeBrainModelPath: serverBrainFile(cfg),
      configuredBinaryPath: managedCfg?.binaryPath,
      discoveredBinaryPath: binaryPath,
    });
    return {
      useManaged: autoDecision.useManagedLlama && autoDecision.resolvedModelPath !== null,
      binaryPath,
      modelPath: autoDecision.resolvedModelPath,
    };
  }

  const fasterReplies = createFasterReplies({
    config: deps.config,
    dataPath: deps.dataPath,
    fetchImpl: deps.fetchImpl,
    serverChoice: managedServerChoice,
    getServer: () => managedLlamaServer,
    isStandInActive: () => engineHold.held(),
    isTurnActive: () => deps.getBrain()?.isTurnActive() === true,
    isOffline: () => deps.getOfflineCoordinator()?.isOffline() === true,
    totalVramBytes: async () => {
      await deps.waitForHardwareProfile?.();
      return deps.getResourceGovernor()?.getSnapshot().totalVramBytes || null;
    },
  });

  function registerProvidersFromConfig(cfg: Config): void {
    const modelRouter = deps.getModelRouter();
    const engine = deps.getEngine();
    if (!modelRouter || !engine) return;
    deps.getResourceGovernor()?.admitDefaultSentinels();
    const managedCfg = cfg.inference.managedLlamaServer;
    // A hold is read first: while her built-in engine stands in, the server is not built.
    if (!engineHold.held() && managedServerChoice(cfg).useManaged) {
      const configuredRpcTunnels = managedCfg?.rpcTunnels ?? [];
      const hadRpcManager = rpcTunnelManager !== null;
      if (configuredRpcTunnels.length > 0 && !rpcTunnelManager) {
        rpcTunnelManager = new LlamaRpcTunnelManager();
      } else if (configuredRpcTunnels.length === 0 && rpcTunnelManager) {
        const prevRpc = rpcTunnelManager;
        rpcTunnelManager = null;
        distributedFabric = null;
        void prevRpc.killAll("rpc-tunnels-cleared").catch(() => undefined);
      }
      if (rpcTunnelManager && configuredRpcTunnels.length > 0) {
        distributedFabric = new LlamaRpcDistributedFabric({
          manager: rpcTunnelManager,
          tunnels: configuredRpcTunnels,
        });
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
            const localEngine = deps.config.value.inference.localEngine;
            const effectiveModelPath =
              (cur?.modelPath ?? "").trim() || (serverBrainFile(deps.config.value) ?? "");
            const enabled =
              localEngine === "node-llama-cpp"
                ? false
                : cur?.enabled === true ||
                  localEngine === "llama-server" ||
                  localEngine === "auto" ||
                  (localEngine === undefined && cur?.enabled !== false);
            return {
              enabled,
              modelPath: effectiveModelPath,
              ...(cur?.modelId?.trim() ? { modelId: cur.modelId.trim() } : {}),
              mmprojPath: cur?.mmprojPath?.trim() || null,
              ...(cur?.binaryPath?.trim() ? { binaryPath: cur.binaryPath.trim() } : {}),
              ...(cur && cur.port > 0 ? { port: cur.port } : {}),
              contextSize: deps.config.value.contextSize,
              enableMtp: cur?.enableMtp === true,
              speculativeMode: cur?.speculativeMode ?? "auto",
              modelsDir: modelsDir(deps.dataPath),
              cpuMoeLayers: cur?.cpuMoeLayers ?? null,
              parallelSlots: cur?.parallelSlots ?? DEFAULT_PARALLEL_SLOTS,
              ...(deps.config.value.inference.executionEngineProfile
                ? { executionEngineProfile: deps.config.value.inference.executionEngineProfile }
                : {}),
              ...extractExtendedManagedLlamaConfig(
                cur,
                (deps.config.value as Record<string, unknown>)["strictVerifiedMode"],
              ),
              ...(cur?.rpcTunnels && cur.rpcTunnels.length > 0
                ? { rpcTunnels: cur.rpcTunnels }
                : {}),
              ...(deps.config.value.computeAudio
                ? {
                    preferredQuant: deps.config.value.computeAudio.preferredQuant,
                    optInFp4: deps.config.value.computeAudio.experimentalFp4OptIn === true,
                  }
                : {}),
              idleUnloadMs:
                deps.config.value.idleUnloadMinutes > 0
                  ? deps.config.value.idleUnloadMinutes * 60_000
                  : 0,
              handsOff: deps.config.value.handsOff === true,
              dataDir: deps.dataPath,
            };
          },
          hasActiveLora: async () => {
            try {
              const project = await deps.getProjectLoraAdapters?.()?.getStatusSnapshot();
              if (project && project.adapters.length > 0) return true;
              const epoch = await getSdftEpochManager().checkActiveEpochForBaseModel({});
              return epoch.storedActiveEpochId !== null;
            } catch {
              // Locked, or unreadable: `resolveActiveLora` finds none either.
              return false;
            }
          },
          resolveActiveLora: async (ctx) => {
            try {
              const projectLora = deps.getProjectLoraAdapters?.();
              if (projectLora) {
                const resolvedProject = await projectLora.resolveActiveAdapterForBaseModel({
                  baseModelSha256: ctx?.baseModelSha256 ?? null,
                });
                if (resolvedProject) return resolvedProject;
              }
              return await resolveSdftLoraSpecForBaseModel({
                manager: getSdftEpochManager(),
                base: resolveBase(),
                overrideModelPath: ctx?.modelPath,
                overrideBaseModelSha256: ctx?.baseModelSha256,
              });
            } catch {
              return null;
            }
          },
          extraBinDirs: extraManagedBinDirs,
          checkModelFile: async (modelPath) => {
            const configured = deps.config.value.inference.managedLlamaServer?.modelPath ?? "";
            // A file he chose himself is his; only the app's own brains have a digest to match.
            if (configured.trim() !== "") return;
            try {
              await checkBrainFile(modelPath, modelsDir(deps.dataPath));
            } catch (error) {
              // The file is gone now: whatever answers without it takes over from here.
              registerProvidersFromConfig(deps.config.value);
              throw error;
            }
          },
          idleUnloadMs:
            deps.config.value.idleUnloadMinutes > 0
              ? deps.config.value.idleUnloadMinutes * 60_000
              : 0,
          isHandsOff: () => deps.config.value.handsOff === true,
          dataDir: deps.dataPath,
          ...(rpcTunnelManager ? { rpcTunnelManager } : {}),
          ...(resourceGovernor ? { resourceGovernor } : {}),
          gpuBusy: gameRunning,
          slot0PrewarmProvider: () => deps.getBrain()?.buildPrewarmPrefixSpec() ?? null,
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
        distributedFabric = null;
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
    const cascade = buildCloudCascadeRpcHandlers({
      deps,
      getManagedLlamaServer: () => managedLlamaServer,
      getDistributedFabric: () => distributedFabric,
      getSdftEpochManager,
      resolveBase,
      getEffectiveInferenceLocality,
      getOffMachineConsentState,
      applyActivatedCustomBrain,
      resolveCustomHfSource,
      recallModelStatus,
      allowRecallModelDownload,
      helperModelStatus,
      allowHelperModelDownload,
      fasterReplies,
      setForcedOffline,
      runHybrid,
    });
    return { ...cascade, ...fasterReplies.buildRpcHandlers() };
  }

  /** The server binary the managed server would run now, held or not; null with no server. */
  function managedServerBinary(): string | null {
    const choice = managedServerChoice(deps.config.value);
    return choice.useManaged ? choice.binaryPath : null;
  }

  async function disposeManagedLlamaServer(): Promise<void> {
    engineHold.stopUnloadWait();
    await fasterReplies.dispose();
    await managedLlamaServer?.dispose().catch(() => undefined);
    managedLlamaServer = null;
    distributedFabric = null;
    if (rpcTunnelManager) {
      const prevRpc = rpcTunnelManager;
      rpcTunnelManager = null;
      await prevRpc.killAll("dispose").catch(() => undefined);
    }
  }

  return {
    getManagedLlamaServer: () => managedLlamaServer,
    getRpcTunnelManager: () => rpcTunnelManager,
    getDistributedFabric: () => distributedFabric,
    disposeManagedLlamaServer,
    registerProvidersFromConfig,
    setBuiltInEngineHold: (held) => engineHold.set(held),
    isBuiltInEngineHeld: () => engineHold.held(),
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
