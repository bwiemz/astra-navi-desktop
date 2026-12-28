import type { CloudProfileCardFields } from "../../core/cloudProfileCard.ts";
import type { CustomBrainModelEntry } from "../../core/customBrainModel.ts";
import { isLockedDefaultRuleId, type DataRoutingRule } from "../../core/dataRoutingPolicy.ts";
import {
  HELPER_MODEL_KEYS,
  isHelperModelKey,
  type HelperModelKey,
  type HelperModelStatus,
} from "../../core/helperModels.ts";
import type { HybridPipelineRequest } from "../../core/hybridPipeline.ts";
import type { LlamaRpcDistributedFabric } from "../../core/llamaRpcTunnel.ts";
import type { ManagedLlamaServerBackend } from "../../core/llamaServerBackend.ts";
import { validateLocalMlxUrl } from "../../core/mlxEngine.ts";
import {
  validateNpuSentinelClientConfig,
  type ConfiguredNpuSentinelClientOptions,
} from "../../core/npuSentinelSidecar.ts";
import type { OfflineState } from "../../core/offlineCoordinator.ts";
import type { EffectiveInferenceLocality, OpenAiServerPreset } from "../../core/openaiBackend.ts";
import { validateProviderEndpointUrl } from "../../core/providers/index.ts";
import {
  buildSdftStatusForBaseModel,
  canRunOvernightSdft,
  rollbackSdftEpochForBaseModel,
  type resolveConfiguredSdftBaseModel,
  type SdftEpochManager,
  type SdftOvernightGateState,
} from "../../core/sdftEpochManager.ts";
import {
  classifyEndpointLocality,
  CUSTOM_BRAIN_RPC_METHODS,
  isSafeEnvVarName,
  isVramBudgetProfileSetting,
} from "../../shared/customBrainIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";
import type {
  CloudCascadeController,
  CloudCascadeHandlerDeps,
} from "./cloudCascadeHandlers.ts";
import { buildBrainDownloadRpcHandlers } from "./brainDownloadRpc.ts";
import type { RecallModelStatus } from "./helperModelDownloads.ts";
import type { FasterRepliesController } from "./fasterReplies.ts";
import {
  isValidOpenAiPreset,
  isValidProviderKind,
  isValidRoutingMode,
  VALID_OPENAI_PRESETS,
  VALID_PROVIDER_KINDS,
} from "./providerChoices.ts";

export interface CloudCascadeRpcContext {
  deps: CloudCascadeHandlerDeps;
  getManagedLlamaServer: () => ManagedLlamaServerBackend | null;
  getDistributedFabric: () => LlamaRpcDistributedFabric | null;
  getSdftEpochManager: () => SdftEpochManager;
  resolveBase: () => ReturnType<typeof resolveConfiguredSdftBaseModel>;
  getEffectiveInferenceLocality: (taskId?: string) => EffectiveInferenceLocality;
  getOffMachineConsentState: CloudCascadeController["getOffMachineConsentState"];
  applyActivatedCustomBrain: (
    entry: CustomBrainModelEntry | null,
    updateBrain?: boolean,
  ) => Promise<void>;
  resolveCustomHfSource: (params: Record<string, unknown>, signal?: AbortSignal) => Promise<string>;
  recallModelStatus: () => RecallModelStatus;
  allowRecallModelDownload: (options?: { wait?: boolean }) => Promise<RecallModelStatus>;
  helperModelStatus: () => HelperModelStatus[];
  fasterReplies: Pick<FasterRepliesController, "brainRemoved">;
  allowHelperModelDownload: (
    keys: readonly HelperModelKey[],
    options?: { wait?: boolean },
  ) => Promise<HelperModelStatus[]>;
  setForcedOffline: (forced: boolean) => Promise<OfflineState | null>;
  runHybrid: CloudCascadeController["runHybrid"];
}

export function buildCloudCascadeRpcHandlers(
  ctx: CloudCascadeRpcContext,
): Record<string, DaemonRpcHandler> {
  const {
    deps,
    getManagedLlamaServer,
    getDistributedFabric,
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
  } = ctx;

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
    [CUSTOM_BRAIN_RPC_METHODS.inspectHf]: async (params, rpcCtx) => {
      const customBrainManager = deps.getCustomBrainManager();
      if (!customBrainManager) {
        throw new Error("CustomBrainModelManager is not initialized.");
      }
      const source = await resolveCustomHfSource(params, rpcCtx.signal);
      const expectedSha256 =
        typeof params["expectedSha256"] === "string" && params["expectedSha256"].trim()
          ? params["expectedSha256"].trim()
          : undefined;
      return customBrainManager.inspectHf({
        source,
        ...(expectedSha256 ? { expectedSha256 } : {}),
        ...(rpcCtx.signal ? { signal: rpcCtx.signal } : {}),
      });
    },
    [CUSTOM_BRAIN_RPC_METHODS.importHf]: async (params, rpcCtx) => {
      const customBrainManager = deps.getCustomBrainManager();
      if (!customBrainManager) {
        throw new Error("CustomBrainModelManager is not initialized.");
      }
      if (params["userConsented"] !== true) {
        throw new Error(
          "Explicit user consent is required before downloading a custom Hugging Face model (inspectHf first, then pass userConsented: true).",
        );
      }
      const source = await resolveCustomHfSource(params, rpcCtx.signal);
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
        ...(rpcCtx.signal ? { signal: rpcCtx.signal } : {}),
        onProgress: (progress) => {
          rpcCtx.emitEvent("models:custom:progress", progress);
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
      const brainPath = deps.config.value.customBrain.models.find((m) => m.id === id)?.localPath;
      const result = await customBrainManager.remove(id, {
        deleteFiles: params["deleteFiles"] === true,
      });
      if (result.removed && wasActive) {
        await applyActivatedCustomBrain(null);
      }
      if (result.deletedFiles && brainPath) await fasterReplies.brainRemoved(brainPath);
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
      if (typeof rawFields["displayName"] === "string") input.displayName = rawFields["displayName"];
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
    "model.list": () => {
      return (
        deps.getModelRouter()?.listCatalog() ?? {
          cloud: [],
          registeredProviders: [],
          bindings: [],
        }
      );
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
        (engine ? engine.bindTaskModel(bindingInput) : null) ?? modelRouter.bindTask(bindingInput);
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
    ...buildBrainDownloadRpcHandlers(deps.getEngine),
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
    "sdft.status": () => buildSdftStatusForBaseModel(getSdftEpochManager(), resolveBase()),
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
        ...(typeof params["minSamples"] === "number" ? { minSamples: params["minSamples"] } : {}),
      };
      return canRunOvernightSdft(state);
    },
    "sdft.rollback": async (params) => {
      const result = await rollbackSdftEpochForBaseModel({
        manager: getSdftEpochManager(),
        base: resolveBase(),
        params,
      });
      const managedLlamaServer = getManagedLlamaServer();
      if (result.ok && managedLlamaServer?.getActiveLoraPath()) {
        await managedLlamaServer.stop().catch(() => undefined);
      }
      return result;
    },
    "inference.fabric.status": () => ({
      configured: getDistributedFabric() !== null,
      fabric: getDistributedFabric()?.status() ?? null,
      sentinelPlane: deps.getResourceGovernor()?.getSentinelPlaneSnapshot() ?? null,
    }),
    "sentinel.attachSidecar": async (params) => {
      const governor = deps.getResourceGovernor();
      if (!governor) {
        throw new Error("ResourceGovernor is not initialized.");
      }
      const config = params["config"] as ConfiguredNpuSentinelClientOptions | undefined;
      if (!config || typeof config !== "object") {
        throw new Error("sentinel.attachSidecar requires a config object.");
      }
      await validateNpuSentinelClientConfig(config, { dataDir: deps.dataPath });
      const options =
        params["options"] && typeof params["options"] === "object"
          ? (params["options"] as Parameters<
              typeof governor.tier1Sentinel.attachConfiguredSidecar
            >[1])
          : undefined;
      return governor.tier1Sentinel.attachConfiguredSidecar(config, options);
    },
  };
}
