import { ipcMain } from "electron";
import type {
  CloudProfileCardFields,
  CloudProfileCardPreview,
  CloudProfileCardState,
  CloudProfileCardStore,
} from "../../core/cloudProfileCard.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { CustomBrainModelManager } from "../../core/customBrainModel.ts";
import type { LocalEngine } from "../../core/engine.ts";
import { isHelperModelKey, type HelperModelKey } from "../../core/helperModels.ts";
import { BRAIN_MODELS, findCatalogEntry } from "../../core/models.ts";
import type { OfflineState } from "../../core/offlineCoordinator.ts";
import { probeOpenAiModels, type OpenAiProbeResult } from "../../core/openaiBackend.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import type { LlamaVisionSidecar } from "../../core/visionSidecar.ts";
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
import type {
  DiskSpaceCheckView,
  ModelDownloadStatusView,
  OfflineSettingsView,
  SettingsView,
} from "../../shared/settings.ts";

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
  allowHelperModel?: (key: HelperModelKey) => Promise<void>;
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
}
