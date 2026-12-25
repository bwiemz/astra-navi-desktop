import { ipcMain } from "electron";
import type {
  CloudProfileCardFields,
  CloudProfileCardPreview,
  CloudProfileCardState,
  CloudProfileCardStore,
} from "../../core/cloudProfileCard.ts";
import { CLOUD_PROFILE_CARD_DISCLOSED_KIND } from "../../core/cloudProfileCard.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { CostAuditLog } from "../../core/costAudit.ts";
import type { CustomBrainModelManager } from "../../core/customBrainModel.ts";
import type { LocalEngine } from "../../core/engine.ts";
import { isHelperModelKey, type HelperModelKey } from "../../core/helperModels.ts";
import {
  DEFAULT_MANAGED_LLAMA_SERVER_CONFIG,
  DEFAULT_PARALLEL_SLOTS,
  LOOPBACK_LLAMA_HOST,
  type ManagedLlamaServerBackend,
  type ManagedLlamaServerStatus,
} from "../../core/llamaServerBackend.ts";
import type { ModelRouter } from "../../core/modelRouter.ts";
import { BRAIN_MODELS, findCatalogEntry } from "../../core/models.ts";
import type { OfflineState } from "../../core/offlineCoordinator.ts";
import { probeOpenAiModels, type OpenAiProbeResult } from "../../core/openaiBackend.ts";
import { GIB, type ResourceGovernor } from "../../core/resourceGovernor.ts";
import { realClock, type RepairClock } from "../../core/selfRepair/clock.ts";
import { REPAIR_GLANCE_MS, withRepairDeadline } from "../../core/selfRepair/deadline.ts";
import { engineHoldLine } from "../../core/selfRepair/report.ts";
import type { LlamaVisionSidecar } from "../../core/visionSidecar.ts";
import type {
  CascadeFailoverMode,
  CascadeStatusView,
  CloudCostAuditSummaryView,
} from "../../shared/phase3SettingsIpc.ts";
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
} from "../../shared/customBrainIpc.ts";
import type { FasterRepliesChange, FasterRepliesView } from "../../shared/fasterReplies.ts";
import type {
  DiskSpaceCheckView,
  ModelDownloadStatusView,
  OfflineSettingsView,
  SettingsView,
} from "../../shared/settings.ts";
import type { TwoPartDownload } from "./onboardingShippingIpc.ts";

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

export interface CloudCascadeIpcDeps {
  config: ConfigStore;
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  assertDataUnlocked: (actionLabel: string) => void;
  isDataLocked: () => boolean;
  settingsView: () => SettingsView;
  engine: () => LocalEngine | null;
  chooseBrain: (choice: string) => void;
  twoPartDownload?: TwoPartDownload;
  allowHelperModel?: (key: HelperModelKey) => Promise<void>;
  fasterReplies?: (change?: FasterRepliesChange) => Promise<FasterRepliesView | null>;
  allowRecallModel?: () => Promise<void>;
  visionSidecar?: () => LlamaVisionSidecar | null;
  probeFetch?: typeof fetch;
  checkConnectivity?: () => Promise<OfflineState | null>;
  replayOfflineOutbox?: () => Promise<{
    replayed: number;
    failed: number;
    remaining: number;
    skippedOffline: boolean;
  }>;
  resourceGovernor?: () => ResourceGovernor | null;
  customBrainManager?: () => CustomBrainModelManager | null;
  customBrainCall?: <M extends CustomBrainRpcMethod>(
    method: M,
    params: CustomBrainRpcMap[M]["request"],
    onProgress?: (progress: CustomBrainDownloadProgressView) => void,
  ) => Promise<CustomBrainRpcMap[M]["response"]>;
  onCustomBrainChanged?: () => void;
  cloudProfileCard?: () => CloudProfileCardStore | null;
  costAudit?: () => CostAuditLog | null;
  isSessionReadLocalOnly?: () => boolean;
  modelRouter?: () => ModelRouter | null;
  managedLlamaServer?: () => ManagedLlamaServerBackend | null;
  /** G23: since when her built-in engine stands in for her brain's server; null when it does not. */
  builtInEngineHold?: () => Promise<{ since: number } | null>;
  /** The clock the hold's read gives up by (tests pin it). */
  repairClock?: RepairClock;
  onInferenceChanged?: () => Promise<void>;
  onCascadeChanged?: () => Promise<void> | void;
  attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
  sendDownloadProgress: (status: ModelDownloadStatusView) => void;
  sendCustomBrainDownloadProgress: (progress: CustomBrainDownloadProgressView) => void;
  rebuildTrayMenu: () => void;
}

export function registerCloudCascadeIpc(deps: CloudCascadeIpcDeps): void {
  const { config, assertSettingsWindow, assertDataUnlocked, settingsView } = deps;

  ipcMain.handle(
    "settings:download-brain",
    async (event, tier: unknown): Promise<SettingsView> => {
      assertSettingsWindow(event);
      if (
        typeof tier !== "string" ||
        (tier !== "auto" && !Object.hasOwn(BRAIN_MODELS, tier) && findCatalogEntry(tier) === null)
      ) {
        throw new Error("Choose a valid brain tier.");
      }
      // She keeps the brain she has until this one is here, and then changes over by herself.
      if (await deps.twoPartDownload?.joinOrMakeWay(tier)) return settingsView();
      deps.chooseBrain(tier);
      await config.update({ brain: tier });
      void deps
        .engine()
        ?.startBackgroundDownload(tier)
        .then(deps.sendDownloadProgress)
        .catch(() => undefined);
      return settingsView();
    },
  );

  ipcMain.handle(
    "settings:allow-helper-model",
    async (event, key: unknown): Promise<SettingsView> => {
      assertSettingsWindow(event);
      if (!isHelperModelKey(key)) throw new Error("That is not one of the helper models.");
      if (deps.allowHelperModel) {
        await deps.allowHelperModel(key);
      } else {
        await config.update({
          helperModels: { ...config.value.helperModels, [key]: true },
        });
      }
      return settingsView();
    },
  );

  ipcMain.handle(
    "settings:faster-replies",
    async (event, raw: unknown): Promise<FasterRepliesView | null> => {
      assertSettingsWindow(event);
      if (raw === undefined || raw === null) return (await deps.fasterReplies?.()) ?? null;
      const change = raw as Partial<Record<keyof FasterRepliesChange, unknown>>;
      const { id } = change;
      if ((change.do !== "allow" && change.do !== "remove") || typeof id !== "string" || !id) {
        throw new Error("That is not something faster replies can do.");
      }
      if (!deps.fasterReplies) throw new Error("She is not running yet.");
      return deps.fasterReplies({ do: change.do, id });
    },
  );

  ipcMain.handle("settings:allow-recall-model", async (event): Promise<SettingsView> => {
    assertSettingsWindow(event);
    if (!deps.allowRecallModel) throw new Error("The recall model cannot be fetched from here.");
    await deps.allowRecallModel();
    return settingsView();
  });

  ipcMain.handle(
    "settings:disk-space",
    async (event, tier: unknown): Promise<DiskSpaceCheckView> => {
      assertSettingsWindow(event);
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
    assertSettingsWindow(event);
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
    assertSettingsWindow(event);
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
    deps.sendDownloadProgress(st);
    return st;
  });

  ipcMain.handle("settings:download-resume", async (event): Promise<ModelDownloadStatusView> => {
    assertSettingsWindow(event);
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
    deps.sendDownloadProgress(st);
    return st;
  });

  ipcMain.handle(
    "settings:download-mmproj",
    async (
      event,
    ): Promise<
      { ok: true; view: SettingsView; path: string } | { ok: false; view: SettingsView; error: string }
    > => {
      assertSettingsWindow(event);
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

  ipcMain.handle(
    "settings:test-inference",
    async (event, raw: unknown): Promise<OpenAiProbeResult> => {
      assertSettingsWindow(event);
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
    "settings:check-connectivity",
    async (event): Promise<{ state: OfflineSettingsView; view: SettingsView }> => {
      assertSettingsWindow(event);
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
      assertSettingsWindow(event);
      const res = deps.replayOfflineOutbox
        ? await deps.replayOfflineOutbox()
        : { replayed: 0, failed: 0, remaining: 0, skippedOffline: false };
      return { ...res, view: settingsView() };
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
      assertSettingsWindow(event);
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
      assertSettingsWindow(event);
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
      assertSettingsWindow(event);
      if (deps.isDataLocked()) {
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
        const data = await runCustomBrain(CUSTOM_BRAIN_RPC_METHODS.importHf, req, (progress) =>
          deps.sendCustomBrainDownloadProgress(progress),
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
      assertSettingsWindow(event);
      if (deps.isDataLocked()) {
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
      assertSettingsWindow(event);
      if (deps.isDataLocked()) {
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
      assertSettingsWindow(event);
      if (deps.isDataLocked()) {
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
      assertSettingsWindow(event);
      if (deps.isDataLocked()) {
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
      assertSettingsWindow(event);
      const req = raw && typeof raw === "object" ? (raw as HardwareRecommendProfileRequest) : {};
      if (req.apply === true && deps.isDataLocked()) {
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

  ipcMain.handle(
    "settings:cloud-profile-card-get",
    async (
      event,
    ): Promise<{
      state: CloudProfileCardState | null;
      preview: CloudProfileCardPreview | null;
    }> => {
      assertSettingsWindow(event);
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
      assertSettingsWindow(event);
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
      assertSettingsWindow(event);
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

  let cascadeModeOverride: CascadeFailoverMode | null = null;

  const buildCascadeStatus = (): CascadeStatusView => {
    const controller = deps.modelRouter?.()?.getCascadeController() ?? null;
    const ctrlCfg = controller?.getConfig();
    const enabled = ctrlCfg?.enabled ?? config.value.tier10.modelCascade === true;
    const target = controller?.getEscalationTarget() ?? null;
    const snap = deps.resourceGovernor?.()?.getSnapshot() ?? null;
    const totalVramBytes = snap?.totalVramBytes ?? 0;
    const vramGuardActive = totalVramBytes > 0 && totalVramBytes <= 16 * GIB;
    const mode: CascadeFailoverMode = !enabled
      ? "local-only"
      : cascadeModeOverride && cascadeModeOverride !== "local-only"
        ? cascadeModeOverride
        : config.value.yieldToGames && target && Boolean(target.baseUrl)
          ? "game-mode-lan-failover"
          : "small-to-large";
    return {
      enabled,
      mode,
      confidenceThreshold: ctrlCfg?.confidenceThreshold ?? 0.72,
      targetLabel: target ? `${target.provider}:${target.modelId}` : null,
      vramGuardActive,
      stats: controller?.getStats() ?? null,
    };
  };

  const buildManagedLlamaStatus = (): ManagedLlamaServerStatus => {
    const live = deps.managedLlamaServer?.();
    if (live) return live.status();
    const saved = config.value.inference.managedLlamaServer;
    return {
      enabled: saved?.enabled === true,
      running: false,
      available: false,
      host: LOOPBACK_LLAMA_HOST,
      port: saved && saved.port > 0 ? saved.port : null,
      endpoint: null,
      binaryPath: saved?.binaryPath?.trim() || null,
      modelPath: saved?.modelPath?.trim() || "",
      modelId: saved?.modelId?.trim() || "",
      mmprojPath: saved?.mmprojPath?.trim() || null,
      unifiedVisionActive: false,
      estimatedCudaContextSavedMb: 0,
      gpuLayers: String(DEFAULT_MANAGED_LLAMA_SERVER_CONFIG.gpuLayers ?? "99"),
      mtpEnabled: saved?.enableMtp === true,
      cpuMoeLayers: saved?.cpuMoeLayers ?? null,
      lastError: null,
    };
  };

  ipcMain.handle(
    "settings:cost-audit-summary",
    async (event): Promise<CloudCostAuditSummaryView | null> => {
      assertSettingsWindow(event);
      const sessionReadLocalOnly =
        deps.isSessionReadLocalOnly?.() ?? deps.engine()?.isSessionLocalOnly?.() === true;
      const sessionLocalOnlyReason = sessionReadLocalOnly
        ? "Session read local-only or tainted context; off-machine egress blocked."
        : null;
      const audit = deps.costAudit?.() ?? null;
      if (audit) {
        const summary = audit.summarize();
        const entries = audit.query({ limit: 500 });
        const cardEntries = entries.filter((entry) =>
          entry.disclosedDataKinds.includes(CLOUD_PROFILE_CARD_DISCLOSED_KIND),
        );
        const offMachineCalls = Object.values(summary.byProvider).reduce(
          (sum, provider) => sum + provider.calls,
          0,
        );
        return {
          offMachineCalls,
          blockedCalls: summary.blockedCount,
          estimatedCostUsd: summary.totalCostUsd,
          cloudProfileCardDisclosures: cardEntries.length,
          lastDisclosedAt: cardEntries[0]?.at ?? null,
          sessionReadLocalOnly,
          sessionLocalOnlyReason,
        };
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        const res = await remote
          .call<{
            entries?: Array<{
              at?: string;
              disclosedDataKinds?: readonly string[];
            }>;
            summary?: {
              byProvider?: Record<string, { calls?: number }>;
              blockedCount?: number;
              totalCostUsd?: number;
            };
          }>("safety.audit", { limit: 500 })
          .catch(() => null);
        if (res?.summary) {
          const entries = Array.isArray(res.entries) ? res.entries : [];
          const cardEntries = entries.filter(
            (entry) =>
              Array.isArray(entry.disclosedDataKinds) &&
              entry.disclosedDataKinds.includes(CLOUD_PROFILE_CARD_DISCLOSED_KIND),
          );
          const offMachineCalls = Object.values(res.summary.byProvider ?? {}).reduce(
            (sum, provider) => sum + (provider.calls ?? 0),
            0,
          );
          return {
            offMachineCalls,
            blockedCalls: res.summary.blockedCount ?? 0,
            estimatedCostUsd: res.summary.totalCostUsd ?? 0,
            cloudProfileCardDisclosures: cardEntries.length,
            lastDisclosedAt:
              typeof cardEntries[0]?.at === "string" ? cardEntries[0].at : null,
            sessionReadLocalOnly,
            sessionLocalOnlyReason,
          };
        }
      }
      return {
        offMachineCalls: 0,
        blockedCalls: 0,
        estimatedCostUsd: 0,
        cloudProfileCardDisclosures: 0,
        lastDisclosedAt: null,
        sessionReadLocalOnly,
        sessionLocalOnlyReason,
      };
    },
  );

  ipcMain.handle(
    "settings:cascade-status",
    async (event): Promise<CascadeStatusView> => {
      assertSettingsWindow(event);
      return buildCascadeStatus();
    },
  );

  ipcMain.handle(
    "settings:cascade-configure",
    async (event, raw?: unknown): Promise<CascadeStatusView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("configuring model cascade");
      const rec =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const nextEnabled =
        typeof rec["enabled"] === "boolean"
          ? rec["enabled"]
          : config.value.tier10.modelCascade === true;
      if (nextEnabled && config.value.handsOff) {
        throw new Error("Refused enabling model cascade while Hands-Off is active.");
      }
      const rawMode = rec["mode"];
      const nextMode: CascadeFailoverMode = !nextEnabled
        ? "local-only"
        : rawMode === "game-mode-lan-failover" || rawMode === "small-to-large"
          ? rawMode
          : "small-to-large";
      cascadeModeOverride = nextMode;
      const rawThreshold = rec["confidenceThreshold"];
      const nextThreshold =
        typeof rawThreshold === "number" && Number.isFinite(rawThreshold)
          ? Math.max(0.5, Math.min(0.95, rawThreshold))
          : 0.72;
      await config.update({
        tier10: { ...config.value.tier10, modelCascade: nextEnabled },
      });
      const controller = deps.modelRouter?.()?.getCascadeController() ?? null;
      controller?.configure({
        enabled: nextEnabled,
        confidenceThreshold: nextThreshold,
      });
      await deps.onCascadeChanged?.();
      return buildCascadeStatus();
    },
  );

  ipcMain.handle(
    "settings:managed-llama-status",
    async (event): Promise<ManagedLlamaServerStatus> => {
      assertSettingsWindow(event);
      const status = buildManagedLlamaStatus();
      // G23: while her built-in engine stands in, the line names it, not the server. Read from her
      // repair log, which a stalled daemon may never answer: the rest of the status is not held
      // up past a glance, and the line is left as it was.
      const readHold = deps.builtInEngineHold;
      const hold = readHold
        ? await withRepairDeadline("repair.list", readHold(), deps.repairClock ?? realClock, {
            ms: REPAIR_GLANCE_MS,
          }).catch(() => null)
        : null;
      return hold ? { ...status, standIn: { line: engineHoldLine(hold.since) } } : status;
    },
  );

  ipcMain.handle(
    "settings:managed-llama-configure",
    async (event, raw?: unknown): Promise<ManagedLlamaServerStatus> => {
      assertSettingsWindow(event);
      assertDataUnlocked("configuring managed llama-server");
      const rec =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const enabled = rec["enabled"] === true;
      if (enabled && config.value.handsOff) {
        throw new Error("Refused enabling managed llama-server while Hands-Off is active.");
      }
      const prev = config.value.inference.managedLlamaServer;
      await config.update({
        inference: {
          ...config.value.inference,
          managedLlamaServer: {
            // Everything this switch does not show stays as it was saved.
            ...prev,
            enabled,
            modelPath: prev?.modelPath ?? "",
            modelId: prev?.modelId ?? "",
            mmprojPath: prev?.mmprojPath ?? "",
            binaryPath: prev?.binaryPath ?? "",
            port: prev?.port ?? 0,
            enableMtp: typeof rec["enableMtp"] === "boolean" ? rec["enableMtp"] : (prev?.enableMtp ?? false),
            cpuMoeLayers: prev?.cpuMoeLayers ?? null,
            parallelSlots: prev?.parallelSlots ?? DEFAULT_PARALLEL_SLOTS,
            singleSlotChosen: true,
          },
        },
      });
      await deps.onInferenceChanged?.();
      return buildManagedLlamaStatus();
    },
  );
}
