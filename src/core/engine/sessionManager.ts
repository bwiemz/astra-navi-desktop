import { createHash } from "node:crypto";
import { basename } from "node:path";
import type {
  ChatHistoryItem,
  ChatSessionModelFunctions,
  LlamaChatSession,
  Token,
  TokenBias,
} from "node-llama-cpp";
import { ClusterRoutedChatSession } from "../clusterChatSession.ts";
import { withToolAwareContextFit } from "../contextFit.ts";
import { DataRoutingPolicy, DataRoutingPolicyViolationError } from "../dataRoutingPolicy.ts";
import {
  DEFAULT_EXECUTION_ENGINE_PROFILE,
  isExecutionEngineProfileId,
  resolveExecutionEngine,
  resolveExecutionEngineLaunchPlan,
  type ExecutionEngineProfileId,
} from "../executionEngineProfile.ts";
import {
  unprobedExecutionEngineCapabilities,
  type ExecutionEngineCapabilities,
} from "../llamaServerBackend/executionEngineProbe.ts";
import {
  collectOffMachinePrivacySignals,
  ExclusionPolicy,
  findExclusionPolicyViolation,
} from "../exclusionPolicy.ts";
import {
  recommendModelRunPlan,
  selectComputeBackend,
  type ComputeBackend,
  type HardwareProfile,
} from "../hardwareTuner.ts";
import { scrubTextForCloud } from "../hybridPipeline.ts";
import type { WordLogitBiasCarrier } from "../llamaServerBackend.ts";
import { stripMemoriesForCloud, type ModelBinding, type ModelRouter, type TaskRoutingContext } from "../modelRouter.ts";
import {
  BRAIN_MODELS,
  findCatalogEntry,
  resolveBrain,
  resolveReasoningHistoryRule,
  type BrainModel,
  type ReasoningHistoryRule,
  type resolveMtpLaunchConfig,
} from "../models.ts";
import {
  classifyInferenceEndpoint,
  OpenAiCompatibleSession,
  type ChatSessionLike,
  type describeInferenceLocality,
  type InferenceBackendConfig,
} from "../openaiBackend.ts";
import { isLocalOnlyLocality, type ProviderKind, type ProviderLocality } from "../providers/types.ts";
import {
  applyReasoningHistoryPolicy,
  buildEngineLlamaCppArgs,
  instructionsAlone,
  sanitizeHistoryForCloud,
  takeNamedCheckpoint,
} from "./helpers.ts";
import { GIB, type EngineOptions, type Loaded, type RoutedSessionState } from "./shared.ts";

export interface SessionManagerHost {
  getOptions(): EngineOptions;
  isDisposed(): boolean;
  getLoaded(): Loaded | null;
  getLastTotalVramBytes(): number | null;
  getLastFreeVramBytes?(): number | null;
  getHistoryRef(): ChatHistoryItem[];
  setHistoryRef(items: ChatHistoryItem[]): void;
  getRoutedSession(): RoutedSessionState | null;
  setRoutedSession(session: RoutedSessionState | null): void;
  isRoutedStale(): boolean;
  setRoutedStale(stale: boolean): void;
  isRoutedSessionWasIsolated(): boolean;
  setRoutedSessionWasIsolated(isolated: boolean): void;
  getRoutedSessionSyncedCount(): number;
  setRoutedSessionSyncedCount(count: number): void;
  getRemoteSession(): OpenAiCompatibleSession | null;
  setRemoteSession(session: OpenAiCompatibleSession | null): void;
  isRemoteStale(): boolean;
  setRemoteStale(stale: boolean): void;
  isRemoteSessionWasIsolated(): boolean;
  setRemoteSessionWasIsolated(isolated: boolean): void;
  getRemoteSessionSyncedCount(): number;
  setRemoteSessionSyncedCount(count: number): void;
  getModelRouter(): ModelRouter | undefined;
  getExclusionPolicy(): ExclusionPolicy | undefined;
  getDataRoutingPolicy(): DataRoutingPolicy | undefined;
  getActiveTaskId(): string;
  getActiveTaskContext(): TaskRoutingContext;
  getExecutionEngineProfile?: () => ExecutionEngineProfileId;
  isSessionLocalOnly(): boolean;
  getRouteOverride(): { taskId: string; binding: ModelBinding; token: object } | null;
  setResting(resting: boolean): void;
  cancelIdleUnload(): void;
  explicitBindingFor(taskId: string): ModelBinding | undefined;
  resolveConversationRoute(taskId: string): ReturnType<ModelRouter["resolveForTask"]>;
  activeRemoteConfig(): InferenceBackendConfig | null;
  requireRemoteConfigIfSelected(): InferenceBackendConfig | null;
  inferenceLocality(): ReturnType<typeof describeInferenceLocality>;
  nativeLocalSession(
    systemPrompt: string,
    sessionOptions?: { download?: boolean },
  ): Promise<LlamaChatSession>;
  filterHistoryForCloud(
    history: readonly ChatHistoryItem[],
    targetProvider: ProviderKind,
    targetLocality: ProviderLocality,
  ): Promise<ChatHistoryItem[]>;
}

export function syncHistoryFromActiveSession(host: SessionManagerHost): void {
  const routedSession = host.getRoutedSession();
  if (routedSession && !host.isRoutedStale()) {
    const items = routedSession.session
      .getChatHistory()
      .filter((item) => item.type !== "system");
    if (host.isRoutedSessionWasIsolated()) {
      const synced = host.getRoutedSessionSyncedCount();
      if (items.length > synced) {
        host.getHistoryRef().push(...items.slice(synced));
        host.setRoutedSessionSyncedCount(items.length);
      }
    } else {
      host.setHistoryRef(items);
    }
    return;
  }
  const remoteSession = host.getRemoteSession();
  if (remoteSession && !host.isRemoteStale()) {
    const items = remoteSession.getChatHistory().filter((item) => item.type !== "system");
    if (host.isRemoteSessionWasIsolated()) {
      const synced = host.getRemoteSessionSyncedCount();
      if (items.length > synced) {
        host.getHistoryRef().push(...items.slice(synced));
        host.setRemoteSessionSyncedCount(items.length);
      }
    } else {
      host.setHistoryRef(items);
    }
    return;
  }
  const loaded = host.getLoaded();
  if (loaded && !loaded.stale) {
    host.setHistoryRef(loaded.session.getChatHistory().filter((item) => item.type !== "system"));
  }
}

/** The conversation without its system prompt. */
export function consumeDroppedExchanges(host: SessionManagerHost): number {
  let dropped = 0;
  const routed = host.getRoutedSession();
  if (routed && !host.isRoutedStale() && typeof routed.session.consumeDroppedExchanges === "function") {
    dropped += routed.session.consumeDroppedExchanges();
  }
  const remote = host.getRemoteSession();
  if (remote && !host.isRemoteStale() && typeof remote.consumeDroppedExchanges === "function") {
    dropped += remote.consumeDroppedExchanges();
  }
  const loaded = host.getLoaded();
  const loadedSession = loaded?.session as { consumeDroppedExchanges?(): number } | undefined;
  if (loaded && !loaded.stale && typeof loadedSession?.consumeDroppedExchanges === "function") {
    dropped += loadedSession.consumeDroppedExchanges();
  }
  return dropped;
}

export function getHistory(host: SessionManagerHost): ChatHistoryItem[] {
  const routedSession = host.getRoutedSession();
  if (routedSession && !host.isRoutedStale()) {
    const items = routedSession.session
      .getChatHistory()
      .filter((item) => item.type !== "system");
    if (host.isRoutedSessionWasIsolated()) {
      return [...host.getHistoryRef(), ...items.slice(host.getRoutedSessionSyncedCount())];
    }
    return items;
  }
  const remoteSession = host.getRemoteSession();
  if (remoteSession && !host.isRemoteStale()) {
    const items = remoteSession.getChatHistory().filter((item) => item.type !== "system");
    if (host.isRemoteSessionWasIsolated()) {
      return [...host.getHistoryRef(), ...items.slice(host.getRemoteSessionSyncedCount())];
    }
    return items;
  }
  const loaded = host.getLoaded();
  const items =
    loaded && !loaded.stale ? loaded.session.getChatHistory() : host.getHistoryRef();
  return items.filter((item) => item.type !== "system");
}

export function setHistory(host: SessionManagerHost, items: ChatHistoryItem[]): void {
  const prevLocalCount = host.getHistoryRef().length;
  const cleanNext = items.filter((item) => item.type !== "system");
  const loaded = host.getLoaded();
  // An emptied conversation keeps the session lock ("take back" of its only exchange, a
  // dry run's first turn put back): only a new conversation lifts it, through
  // clearSessionLocalOnly.
  const routedSession = host.getRoutedSession();
  if (routedSession && !host.isRoutedStale()) {
    const system = routedSession.session
      .getChatHistory()
      .filter((item) => item.type === "system");
    if (host.isRoutedSessionWasIsolated()) {
      const current = routedSession.session
        .getChatHistory()
        .filter((item) => item.type !== "system");
      const synced = host.getRoutedSessionSyncedCount();
      if (cleanNext.length <= prevLocalCount) {
        host.setHistoryRef(cleanNext);
        if (cleanNext.length === prevLocalCount && synced > 0) {
          const transferredPrefix = current.slice(0, synced);
          routedSession.session.setChatHistory([...system, ...transferredPrefix]);
          host.setRoutedSessionSyncedCount(transferredPrefix.length);
        } else {
          routedSession.session.setChatHistory([...system]);
          if (cleanNext.length > 0 && synced > 0) {
            host.setRoutedStale(true);
          }
          host.setRoutedSessionSyncedCount(0);
        }
      } else {
        host.setHistoryRef(cleanNext.slice(0, prevLocalCount));
        const cloudTail = cleanNext.slice(prevLocalCount);
        const transferredPrefix = current.slice(0, synced);
        routedSession.session.setChatHistory([
          ...system,
          ...transferredPrefix,
          ...cloudTail,
        ]);
        host.setRoutedSessionSyncedCount(transferredPrefix.length);
      }
    } else {
      host.setHistoryRef(cleanNext);
      routedSession.session.setChatHistory([...system, ...host.getHistoryRef()]);
    }
    if (loaded && !loaded.stale) {
      const loadedSystem = loaded.session
        .getChatHistory()
        .filter((item) => item.type === "system");
      loaded.session.setChatHistory([...loadedSystem, ...host.getHistoryRef()]);
    }
    return;
  }
  const remoteSession = host.getRemoteSession();
  if (remoteSession && !host.isRemoteStale()) {
    const system = remoteSession.getChatHistory().filter((item) => item.type === "system");
    if (host.isRemoteSessionWasIsolated()) {
      const current = remoteSession.getChatHistory().filter((item) => item.type !== "system");
      const synced = host.getRemoteSessionSyncedCount();
      if (cleanNext.length <= prevLocalCount) {
        host.setHistoryRef(cleanNext);
        if (cleanNext.length === prevLocalCount && synced > 0) {
          const transferredPrefix = current.slice(0, synced);
          remoteSession.setChatHistory([...system, ...transferredPrefix]);
          host.setRemoteSessionSyncedCount(transferredPrefix.length);
        } else {
          remoteSession.setChatHistory([...system]);
          if (cleanNext.length > 0 && synced > 0) {
            host.setRemoteStale(true);
          }
          host.setRemoteSessionSyncedCount(0);
        }
      } else {
        host.setHistoryRef(cleanNext.slice(0, prevLocalCount));
        const cloudTail = cleanNext.slice(prevLocalCount);
        const transferredPrefix = current.slice(0, synced);
        remoteSession.setChatHistory([...system, ...transferredPrefix, ...cloudTail]);
        host.setRemoteSessionSyncedCount(transferredPrefix.length);
      }
    } else {
      host.setHistoryRef(cleanNext);
      remoteSession.setChatHistory([...system, ...host.getHistoryRef()]);
    }
    if (loaded && !loaded.stale) {
      const loadedSystem = loaded.session
        .getChatHistory()
        .filter((item) => item.type === "system");
      loaded.session.setChatHistory([...loadedSystem, ...host.getHistoryRef()]);
    }
    return;
  }
  host.setHistoryRef(cleanNext);
  if (loaded && !loaded.stale) {
    const system = loaded.session.getChatHistory().filter((item) => item.type === "system");
    loaded.session.setChatHistory([...system, ...host.getHistoryRef()]);
  }
}

/** Adds `items` to this PC's conversation only; see `LocalEngine.appendLocalHistory`. */
export function appendLocalHistory(
  host: SessionManagerHost,
  items: readonly ChatHistoryItem[],
): number {
  const isolated =
    (host.getRoutedSession() !== null &&
      !host.isRoutedStale() &&
      host.isRoutedSessionWasIsolated()) ||
    (host.getRemoteSession() !== null &&
      !host.isRemoteStale() &&
      host.isRemoteSessionWasIsolated());
  if (!isolated) {
    const before = getHistory(host);
    setHistory(host, [...before, ...items]);
    return before.length;
  }
  const before = host.getHistoryRef();
  host.setHistoryRef([...before, ...items]);
  const loaded = host.getLoaded();
  if (loaded && !loaded.stale) {
    const system = loaded.session.getChatHistory().filter((item) => item.type === "system");
    loaded.session.setChatHistory([...system, ...host.getHistoryRef()]);
  }
  return before.length;
}

/**
 * Prepends recovered disk conversation history to the local history store ONLY, without
 * injecting unconsented earlier exchanges into an active isolated off-machine (cloud or
 * Home Cluster) session.
 */
export function prependRecoveredLocalHistory(
  host: SessionManagerHost,
  items: readonly ChatHistoryItem[],
): void {
  const cleanSaved = items.filter((item) => item.type !== "system");
  if (cleanSaved.length === 0) return;
  const loaded = host.getLoaded();
  const routedSession = host.getRoutedSession();
  if (routedSession && !host.isRoutedStale()) {
    if (host.isRoutedSessionWasIsolated()) {
      // Off-machine / isolated session: keep recovered history strictly in local historyRef
      // (and any live on-machine local session), NEVER in the remote/cluster session buffer.
      host.setHistoryRef([...cleanSaved, ...host.getHistoryRef()]);
    } else {
      const system = routedSession.session
        .getChatHistory()
        .filter((item) => item.type === "system");
      const current = routedSession.session
        .getChatHistory()
        .filter((item) => item.type !== "system");
      const next = [...cleanSaved, ...current];
      host.setHistoryRef(next);
      routedSession.session.setChatHistory([...system, ...next]);
    }
    if (loaded && !loaded.stale) {
      const loadedSystem = loaded.session
        .getChatHistory()
        .filter((item) => item.type === "system");
      loaded.session.setChatHistory([...loadedSystem, ...host.getHistoryRef()]);
    }
    return;
  }
  const remoteSession = host.getRemoteSession();
  if (remoteSession && !host.isRemoteStale()) {
    if (host.isRemoteSessionWasIsolated()) {
      host.setHistoryRef([...cleanSaved, ...host.getHistoryRef()]);
    } else {
      const system = remoteSession.getChatHistory().filter((item) => item.type === "system");
      const current = remoteSession.getChatHistory().filter((item) => item.type !== "system");
      const next = [...cleanSaved, ...current];
      host.setHistoryRef(next);
      remoteSession.setChatHistory([...system, ...next]);
    }
    if (loaded && !loaded.stale) {
      const loadedSystem = loaded.session
        .getChatHistory()
        .filter((item) => item.type === "system");
      loaded.session.setChatHistory([...loadedSystem, ...host.getHistoryRef()]);
    }
    return;
  }
  const currentLocal =
    loaded && !loaded.stale
      ? loaded.session.getChatHistory().filter((item) => item.type !== "system")
      : host.getHistoryRef();
  const nextLocal = [...cleanSaved, ...currentLocal];
  host.setHistoryRef(nextLocal);
  if (loaded && !loaded.stale) {
    const system = loaded.session.getChatHistory().filter((item) => item.type === "system");
    loaded.session.setChatHistory([...system, ...nextLocal]);
  }
}

/**
 * Returns the active model's per-family reasoning-history rule (e.g. preserve thinking across
 * tool turns for Qwen3.8 / GLM-4.7-Flash; strip prior thoughts before next user turn for Gemma 4
 * except during active tool-call turns).
 */
export function reasoningHistoryRule(host: SessionManagerHost): ReasoningHistoryRule {
  const remote = host.activeRemoteConfig();
  if (remote?.model) {
    return resolveReasoningHistoryRule(remote.model);
  }
  const loaded = host.getLoaded();
  if (loaded) {
    return resolveReasoningHistoryRule(`${basename(loaded.path)} ${loaded.label}`);
  }
  const choice = host.getOptions().choice;
  const catalogHit = findCatalogEntry(choice);
  if (catalogHit) {
    return resolveReasoningHistoryRule(catalogHit.model);
  }
  if (choice in BRAIN_MODELS) {
    return resolveReasoningHistoryRule(BRAIN_MODELS[choice as BrainModel["id"]]);
  }
  return resolveReasoningHistoryRule(choice);
}

/**
 * Applies the active model family's reasoning-history rule before sending the next user turn
 * (or keeping active tool-turn thoughts when `activeToolTurn: true`), syncing the sanitized
 * history into the live session and returning it.
 */
export function prepareHistoryForNextUserTurn(
  host: SessionManagerHost,
  options?: { activeToolTurn?: boolean },
): ChatHistoryItem[] {
  const rule = reasoningHistoryRule(host);
  const sanitized = applyReasoningHistoryPolicy(getHistory(host), rule, options);
  setHistory(host, sanitized);
  return sanitized;
}

/**
 * Produces a native `llama-server` / `llama.cpp` launch plan for the configured model, hardware
 * profile, and active Phase v8.2 `executionEngineProfile` (`speculative-ar-default`,
 * `lumine2-streaming`, `rwkv7-o1-recurrent`, `block-diffusion-optin`), resolving unsupported
 * profiles fail-closed to `speculative-ar-default`.
 */
export function buildLlamaServerLaunchPlan(
  host: SessionManagerHost,
  profile?: HardwareProfile,
  capabilities?: ExecutionEngineCapabilities | null,
): {
  modelPath: string;
  label: string;
  args: string[];
  mtp: ReturnType<typeof resolveMtpLaunchConfig>;
  computeBackend: ComputeBackend;
  backendFallbackOrder: ComputeBackend[];
  flashAttentionSafe: boolean;
  requestedExecutionEngineProfile: ExecutionEngineProfileId;
  activeExecutionEngineProfile: ExecutionEngineProfileId;
  executionEngineFallbackOccurred: boolean;
  executionEngineFallbackCode: string | null;
  executionEngineFallbackReason: string | null;
  executionEngineLaunchArgOverrides: string[];
} {
  const options = host.getOptions();
  const rawRequested =
    host.getExecutionEngineProfile?.() ??
    options.getExecutionEngineProfile?.() ??
    options.executionEngineProfile ??
    (options.inference as { executionEngineProfile?: unknown } | undefined)?.executionEngineProfile;
  const requestedExecutionEngineProfile: ExecutionEngineProfileId = isExecutionEngineProfileId(
    rawRequested,
  )
    ? rawRequested
    : DEFAULT_EXECUTION_ENGINE_PROFILE;
  const effectiveCaps: ExecutionEngineCapabilities = capabilities ?? {
    ...unprobedExecutionEngineCapabilities("Baseline launch-plan capabilities."),
    probed: true,
    supportsGbnf: true,
    supportsAotWarmup: true,
    supportsNgramMod: true,
    supportsSpecDraftNMax: true,
    kvCacheTypes: ["f16", "q8_0", "q4_0"],
    specTypes: ["ngram-mod"],
  };
  const eeResolution = resolveExecutionEngine({
    requested: requestedExecutionEngineProfile,
    capabilities: effectiveCaps,
  });
  const activeExecutionEngineProfile = eeResolution.active;
  const eePlan = resolveExecutionEngineLaunchPlan(activeExecutionEngineProfile, effectiveCaps);

  const applyExecutionEngineOverrides = (baseArgs: readonly string[]): {
    args: string[];
    overrides: string[];
  } => {
    const out = [...baseArgs];
    const overrides: string[] = [];
    if (
      activeExecutionEngineProfile === "lumine2-streaming" ||
      activeExecutionEngineProfile === "mamba3-mimo-optin" ||
      activeExecutionEngineProfile === "titans-shadow-optin" ||
      activeExecutionEngineProfile === "huginn-looped-optin"
    ) {
      if (
        activeExecutionEngineProfile === "lumine2-streaming" &&
        !out.includes("--parallel") &&
        !out.includes("-np")
      ) {
        out.push("--parallel", "2");
        overrides.push("--parallel", "2");
      }
      for (let i = 0; i < eePlan.args.length; i += 1) {
        const flag = eePlan.args[i];
        if (!flag) continue;
        if (flag === "--warmup" || flag === "--mamba-mimo" || flag === "--titans-lmm") {
          if (!out.includes(flag)) {
            out.push(flag);
            overrides.push(flag);
          }
          continue;
        }
        const val = eePlan.args[i + 1];
        if (val !== undefined && !val.startsWith("-")) {
          if (!out.includes(flag)) {
            out.push(flag, val);
            overrides.push(flag, val);
          }
          i += 1;
        }
      }
    }
    return { args: out, overrides };
  };

  const lastTotalVramBytes = host.getLastTotalVramBytes();
  const lastFreeVramBytes = host.getLastFreeVramBytes?.() ?? null;
  const resolved = resolveBrain(
    options.choice,
    options.modelsDir,
    profile?.totalVramBytes ?? lastTotalVramBytes,
    options.customBrains?.(),
  );
  const effectiveProfile: HardwareProfile = profile ?? {
    gpuName: null,
    totalVramBytes: lastTotalVramBytes ?? 0,
    freeVramBytes: lastFreeVramBytes ?? lastTotalVramBytes ?? 0,
    systemRamBytes: 16 * GIB,
    cpuThreads: options.processorOnly?.threads ?? 4,
    activeGameOrRender: false,
    ...(options.vulkanFlashAttentionSupported !== undefined
      ? { vulkanFlashAttentionSupported: options.vulkanFlashAttentionSupported }
      : {}),
  };
  const backendSel = selectComputeBackend(effectiveProfile, {
    preferred: options.processorOnly ? "cpu" : options.preferredBackend,
  });
  if (resolved.download) {
    const plan = recommendModelRunPlan(effectiveProfile, resolved.download, {
      modelPath: resolved.path,
      modelsDir: options.modelsDir,
      requestedContextSize: options.contextSize,
      enableMtp: options.mtp?.enabled,
      mtpDraftTokens: options.mtp?.draftTokens,
      preferredBackend: options.processorOnly ? "cpu" : options.preferredBackend,
      ...(capabilities
        ? {
            capabilities: {
              supportsSpecType:
                effectiveCaps.supportsMtp ||
                effectiveCaps.supportsNgramMod ||
                effectiveCaps.supportsDflash === true ||
                effectiveCaps.supportsDflash2 === true,
              supportsMtp: effectiveCaps.supportsMtp,
              supportsNgramMod: effectiveCaps.supportsNgramMod,
              supportsDraftSimple: effectiveCaps.specTypes.includes("draft-simple"),
              supportsDflash: effectiveCaps.supportsDflash,
              supportsDflash2: effectiveCaps.supportsDflash2,
              supportsSpecDraftModel: true,
              supportsSpecDraftNMax: effectiveCaps.supportsSpecDraftNMax,
              supportsSpecDraftNMin: effectiveCaps.supportsSpecDraftNMin,
              supportsSpecDraftPMin: effectiveCaps.supportsSpecDraftPMin,
              supportsSpecDraftNgl: effectiveCaps.supportsSpecDraftNgl,
              supportsSpecDraftSampling: effectiveCaps.supportsSpecDraftSampling,
              supportsCacheTypeK: effectiveCaps.kvCacheTypes.length > 0,
              supportsCacheTypeV: effectiveCaps.kvCacheTypes.length > 0,
              supportsBatchSize: effectiveCaps.supportsBatchSize,
              supportsUbatchSize: effectiveCaps.supportsUbatchSize,
              supportsCacheReuse: effectiveCaps.supportsCacheReuse,
            },
          }
        : {}),
    });
    const applied = applyExecutionEngineOverrides(plan.cliArgs);
    return {
      modelPath: resolved.path,
      label: resolved.label,
      args: applied.args,
      mtp: plan.mtp,
      computeBackend: plan.backend.selectedBackend,
      backendFallbackOrder: plan.backend.fallbackOrder,
      flashAttentionSafe: plan.backend.flashAttentionSafe,
      requestedExecutionEngineProfile,
      activeExecutionEngineProfile,
      executionEngineFallbackOccurred: eeResolution.fallbackOccurred,
      executionEngineFallbackCode: eeResolution.fallbackCode,
      executionEngineFallbackReason: eeResolution.fallbackReason,
      executionEngineLaunchArgOverrides: applied.overrides,
    };
  }
  const built = buildEngineLlamaCppArgs({
    modelPath: resolved.path,
    model: { fileName: basename(resolved.path), label: resolved.label },
    contextSize: options.contextSize,
    lean: options.lean,
    mtpEnabled: options.mtp?.enabled,
    mtpDraftTokens: options.mtp?.draftTokens,
    flashAttentionSafe: backendSel.flashAttentionSafe,
  });
  const applied = applyExecutionEngineOverrides(built.args);
  return {
    modelPath: resolved.path,
    label: resolved.label,
    args: applied.args,
    mtp: built.mtp,
    computeBackend: backendSel.selectedBackend,
    backendFallbackOrder: backendSel.fallbackOrder,
    flashAttentionSafe: backendSel.flashAttentionSafe,
    requestedExecutionEngineProfile,
    activeExecutionEngineProfile,
    executionEngineFallbackOccurred: eeResolution.fallbackOccurred,
    executionEngineFallbackCode: eeResolution.fallbackCode,
    executionEngineFallbackReason: eeResolution.fallbackReason,
    executionEngineLaunchArgOverrides: applied.overrides,
  };
}

export async function filterHistoryForCloud(
  host: SessionManagerHost,
  history: readonly ChatHistoryItem[],
  targetProvider: ProviderKind,
  targetLocality: ProviderLocality,
): Promise<ChatHistoryItem[]> {
  if (host.isSessionLocalOnly()) return [];
  const clean = history.filter((item) => item.type !== "system");
  if (clean.length === 0) return [];
  const groups: ChatHistoryItem[][] = [];
  for (let i = 0; i < clean.length; i += 1) {
    const item = clean[i];
    if (!item) continue;
    const next = clean[i + 1];
    if (item.type === "user" && next && next.type === "model") {
      groups.push([item, next]);
      i += 1;
    } else {
      groups.push([item]);
    }
  }
  const options = host.getOptions();
  const modelRouter = host.getModelRouter();
  const activeTaskContext = host.getActiveTaskContext();
  const policy =
    host.getDataRoutingPolicy() ??
    modelRouter?.getDataRoutingPolicy() ??
    new DataRoutingPolicy({
      home: options.home,
      workspace: options.home,
    });
  const activeExclusion =
    host.getExclusionPolicy() ??
    modelRouter?.getExclusionPolicy() ??
    new ExclusionPolicy({
      home: options.home,
      workspace: options.home,
    });
  const kept: ChatHistoryItem[] = [];
  for (const group of groups) {
    const buckets = {
      paths: new Set<string>(activeTaskContext.paths ?? []),
      urls: new Set<string>(activeTaskContext.urls ?? []),
      apps: new Set<string>(activeTaskContext.apps ?? []),
      titles: new Set<string>(activeTaskContext.titles ?? []),
      dataKinds: new Set<string>([...(activeTaskContext.dataKinds ?? []), "history"]),
    };
    for (const item of group) {
      if (item.type === "user") {
        collectOffMachinePrivacySignals([item.text], buckets, activeExclusion);
      } else if (item.type === "model") {
        for (const part of item.response) {
          if (typeof part === "string") {
            collectOffMachinePrivacySignals([part], buckets, activeExclusion);
          } else if (typeof part === "object" && part.type === "functionCall") {
            collectOffMachinePrivacySignals([part.params, part.result], buckets, activeExclusion);
          }
        }
      }
    }
    let blocked = findExclusionPolicyViolation(buckets, activeExclusion) !== null;
    if (!blocked) {
      const decision = await policy.evaluateAsync({
        paths: [...buckets.paths],
        urls: [...buckets.urls],
        apps: [...buckets.apps],
        titles: [...buckets.titles],
        provenance: activeTaskContext.provenance,
        dataKinds: [...buckets.dataKinds],
        targetProvider,
        targetLocality,
      });
      if (!decision.allowed) blocked = true;
    }
    if (!blocked) {
      kept.push(...group);
    }
  }
  return kept;
}

/**
 * Returns a chat session, loading (and if necessary downloading) the model first,
 * or routing through the configured OpenAI-compatible server when selected.
 */
export async function openChatSession(
  host: SessionManagerHost,
  systemPrompt: string,
  sessionOptions: { allowHistoryTransfer?: boolean } = {},
): Promise<LlamaChatSession | OpenAiCompatibleSession | ChatSessionLike> {
  if (host.isDisposed()) throw new Error("The engine has been shut down.");
  const options = host.getOptions();
  const activeTaskId = host.getActiveTaskId();
  const modelRouter = host.getModelRouter();
  const allowHistoryTransfer = sessionOptions.allowHistoryTransfer === true;
  const explicitBinding = host.explicitBindingFor(activeTaskId);
  // A turn the router set aside from where it is bound (local-only data, offline) runs on
  // the local model only if it is already here: it never starts a download.
  let heldBackHere = false;
  if (
    modelRouter &&
    (options.inference?.provider !== "openai-compatible" || Boolean(explicitBinding))
  ) {
    const route = host.resolveConversationRoute(activeTaskId);
    heldBackHere = route.downgradedFrom !== undefined;
    if (
      route.adapter.id !== "local-llama" ||
      route.adapter.locality === "local-loopback" ||
      modelRouter.getCascadeConfig().enabled
    ) {
      host.cancelIdleUnload();
      host.setResting(false);
      const routeLeavesMachine = !isLocalOnlyLocality(route.adapter.locality);
      const routeKey = `${activeTaskId}:${route.adapter.id}:${route.binding.modelId}:${route.dataClassification}`;
      const existingRouted = host.getRoutedSession();
      const needsHistoryTransferUpgrade =
        allowHistoryTransfer &&
        host.isRoutedSessionWasIsolated() &&
        host.getRoutedSessionSyncedCount() === 0 &&
        host.getHistoryRef().length > 0;
      if (
        !existingRouted ||
        host.isRoutedStale() ||
        existingRouted.moved === true ||
        existingRouted.key !== routeKey ||
        needsHistoryTransferUpgrade
      ) {
        syncHistoryFromActiveSession(host);
        const existingRemote = host.getRemoteSession();
        if (existingRemote) {
          existingRemote.dispose();
          host.setRemoteSession(null);
          host.setRemoteStale(false);
          host.setRemoteSessionWasIsolated(false);
          host.setRemoteSessionSyncedCount(0);
        }
        const loaded = host.getLoaded();
        if (loaded) {
          if (!loaded.stale) loaded.session.dispose?.();
          loaded.stale = true;
        }
        host.getRoutedSession()?.session.dispose();
        const effectiveSystem = routeLeavesMachine
          ? scrubTextForCloud(systemPrompt, new Map(), options.home, options.userName)
          : systemPrompt;
        const routeOverride = host.getRouteOverride();
        const overridden =
          routeOverride?.taskId === activeTaskId ? routeOverride.binding : null;
        const created = modelRouter.createSessionForTask({
          taskId: activeTaskId,
          systemPrompt: effectiveSystem,
          context: host.getActiveTaskContext(),
          isSessionLocalOnly: () => host.isSessionLocalOnly(),
          ...(options.isSessionTainted ? { isSessionTainted: options.isSessionTainted } : {}),
          ...(overridden ? { binding: overridden } : {}),
        });
        const label = `${created.route.binding.modelId} (${created.route.adapter.id})`;
        const nextRouted: RoutedSessionState = {
          key: routeKey,
          session: created.session,
          label,
        };
        host.setRoutedSession(nextRouted);
        host.setRoutedStale(false);
        const history = host.getHistoryRef();
        if (routeLeavesMachine) {
          host.setRoutedSessionWasIsolated(true);
          if (allowHistoryTransfer && history.length > 0) {
            const allowedHistory = await host.filterHistoryForCloud(
              history,
              created.route.adapter.id,
              created.route.adapter.locality,
            );
            const sanitized = sanitizeHistoryForCloud(
              allowedHistory,
              options.home,
              options.userName,
            );
            nextRouted.session.setChatHistory([
              { type: "system", text: effectiveSystem },
              ...sanitized,
            ]);
            host.setRoutedSessionSyncedCount(sanitized.length);
          } else {
            host.setRoutedSessionSyncedCount(0);
          }
        } else {
          host.setRoutedSessionWasIsolated(false);
          host.setRoutedSessionSyncedCount(0);
          if (history.length > 0) {
            nextRouted.session.setChatHistory([
              { type: "system", text: effectiveSystem },
              ...history,
            ]);
          }
        }
        options.onStatus({ stage: "ready", label });
        return nextRouted.session;
      } else {
        const loaded = host.getLoaded();
        // On her own model in this process the routed session talks through the loaded one.
        const onLoaded =
          route.adapter.id === "local-llama" && route.adapter.locality !== "local-loopback";
        if (loaded && !onLoaded) {
          if (!loaded.stale) loaded.session.dispose?.();
          loaded.stale = true;
        }
        return existingRouted.session;
      }
    }
  }
  const clearRoutedSession = (onlyHomeCluster: boolean): void => {
    const stale = host.getRoutedSession();
    if (!stale) return;
    const isHomeCluster = stale.key.startsWith("home-cluster:");
    if (onlyHomeCluster ? !isHomeCluster : isHomeCluster) return;
    syncHistoryFromActiveSession(host);
    stale.session.dispose();
    host.setRoutedSession(null);
    host.setRoutedStale(false);
    host.setRoutedSessionWasIsolated(false);
    host.setRoutedSessionSyncedCount(0);
  };
  clearRoutedSession(false);
  if (explicitBinding) {
    clearRoutedSession(true);
    const existingRemote = host.getRemoteSession();
    if (existingRemote) {
      syncHistoryFromActiveSession(host);
      existingRemote.dispose();
      host.setRemoteSession(null);
      host.setRemoteStale(false);
      host.setRemoteSessionWasIsolated(false);
      host.setRemoteSessionSyncedCount(0);
      const loaded = host.getLoaded();
      if (loaded && !loaded.stale) {
        loaded.session.dispose?.();
        loaded.stale = true;
      }
    }
    return host.nativeLocalSession(systemPrompt, { download: !heldBackHere });
  }
  const remote = host.requireRemoteConfigIfSelected();
  if (remote) {
    const checked = classifyInferenceEndpoint(remote.baseUrl);
    const activeTaskContext = host.getActiveTaskContext();
    if (checked.ok && checked.leavesMachine) {
      const activeExcl = host.getExclusionPolicy() ?? modelRouter?.getExclusionPolicy();
      if (activeExcl) {
        const violation = findExclusionPolicyViolation(
          {
            paths: new Set(activeTaskContext.paths ?? []),
            urls: new Set(activeTaskContext.urls ?? []),
            apps: new Set(activeTaskContext.apps ?? []),
            titles: new Set(activeTaskContext.titles ?? []),
            dataKinds: new Set(activeTaskContext.dataKinds ?? []),
          },
          activeExcl,
        );
        if (violation) {
          throw new DataRoutingPolicyViolationError(
            {
              allowed: false,
              mode: "local-only",
              reason: violation.reason,
              matchedRuleId: "exclusion-policy",
            },
            checked.scope,
            "openai",
          );
        }
      }
    }
    const dataRoutingPolicy = host.getDataRoutingPolicy();
    if (dataRoutingPolicy && checked.ok) {
      dataRoutingPolicy.assertAllowed({
        paths: activeTaskContext.paths,
        apps: activeTaskContext.apps,
        urls: activeTaskContext.urls,
        titles: activeTaskContext.titles,
        provenance: activeTaskContext.provenance,
        dataKinds: activeTaskContext.dataKinds,
        targetProvider: "openai",
        targetLocality: checked.scope,
      });
    }
    const remoteLeavesMachine = checked.ok && checked.leavesMachine;
    clearRoutedSession(true);
    host.cancelIdleUnload();
    host.setResting(false);
    const existingRemote = host.getRemoteSession();
    const needsRemoteTransferUpgrade =
      allowHistoryTransfer &&
      host.isRemoteSessionWasIsolated() &&
      host.getRemoteSessionSyncedCount() === 0 &&
      host.getHistoryRef().length > 0;
    if (!existingRemote || host.isRemoteStale() || needsRemoteTransferUpgrade) {
      syncHistoryFromActiveSession(host);
      const loaded = host.getLoaded();
      if (loaded) {
        if (!loaded.stale) loaded.session.dispose?.();
        loaded.stale = true;
      }
      const effectiveSystem = remoteLeavesMachine
        ? scrubTextForCloud(systemPrompt, new Map(), options.home, options.userName)
        : systemPrompt;
      const nextRemote = new OpenAiCompatibleSession(
        remote,
        effectiveSystem,
        options.fetchImpl,
      );
      host.setRemoteSession(nextRemote);
      host.setRemoteStale(false);
      const history = host.getHistoryRef();
      if (remoteLeavesMachine) {
        host.setRemoteSessionWasIsolated(true);
        if (allowHistoryTransfer && history.length > 0 && checked.ok) {
          const allowedHistory = await host.filterHistoryForCloud(
            history,
            "openai",
            checked.scope,
          );
          const sanitized = sanitizeHistoryForCloud(
            allowedHistory,
            options.home,
            options.userName,
          );
          nextRemote.setChatHistory([
            { type: "system", text: effectiveSystem },
            ...sanitized,
          ]);
          host.setRemoteSessionSyncedCount(sanitized.length);
        } else {
          host.setRemoteSessionSyncedCount(0);
        }
      } else {
        host.setRemoteSessionWasIsolated(false);
        host.setRemoteSessionSyncedCount(0);
        if (history.length > 0) {
          nextRemote.setChatHistory([
            { type: "system", text: effectiveSystem },
            ...history,
          ]);
        }
      }
      options.onStatus({ stage: "ready", label: host.inferenceLocality().label });
      return nextRemote;
    }
    return existingRemote;
  }
  // Route ordinary chat turns through configured pinned-PQC-TLS Home Cluster LAN peers when
  // available, allowed by privacy/local-only state, and not pinned to a non-local provider.
  const clusterController = modelRouter?.getClusterFailoverController() ?? null;
  if (
    modelRouter &&
    clusterController &&
    !heldBackHere &&
    !host.isSessionLocalOnly() &&
    options.isSessionTainted?.() !== true
  ) {
    try {
      const configuredPeers = await clusterController.listConfiguredPeers();
      const healthyPeer = configuredPeers.find((peer) => clusterController.isNodeRoutable(peer.id));
      if (healthyPeer) {
        const clusterRouteKey = `home-cluster:${activeTaskId}:${healthyPeer.id}:${healthyPeer.modelId ?? ""}`;
        const label = `${healthyPeer.modelId || healthyPeer.label} (home-cluster)`;
        const existingRouted = host.getRoutedSession();
        const needsHistoryTransferUpgrade =
          allowHistoryTransfer &&
          host.isRoutedSessionWasIsolated() &&
          host.getRoutedSessionSyncedCount() === 0 &&
          host.getHistoryRef().length > 0;
        if (
          existingRouted &&
          !host.isRoutedStale() &&
          existingRouted.moved !== true &&
          existingRouted.key === clusterRouteKey &&
          !needsHistoryTransferUpgrade
        ) {
          options.onStatus({ stage: "ready", label });
          return existingRouted.session;
        }
        const priorSamePeerItems =
          existingRouted &&
          existingRouted.key === clusterRouteKey &&
          !needsHistoryTransferUpgrade
            ? existingRouted.session.getChatHistory().filter((item) => item.type !== "system")
            : null;
        syncHistoryFromActiveSession(host);
        const existingRemote = host.getRemoteSession();
        if (existingRemote) {
          existingRemote.dispose();
          host.setRemoteSession(null);
          host.setRemoteStale(false);
          host.setRemoteSessionWasIsolated(false);
          host.setRemoteSessionSyncedCount(0);
        }
        const loaded = host.getLoaded();
        if (loaded) {
          if (!loaded.stale) loaded.session.dispose?.();
          loaded.stale = true;
        }
        host.getRoutedSession()?.session.dispose();
        const effectiveSystem = scrubTextForCloud(
          stripMemoriesForCloud(systemPrompt),
          new Map(),
          options.home,
          options.userName,
        );
        const history = host.getHistoryRef();
        const priorHistoryOmittedCount =
          !(priorSamePeerItems && priorSamePeerItems.length > 0) &&
          !allowHistoryTransfer &&
          history.length > 0
            ? history.length
            : 0;
        const clusterSession = new ClusterRoutedChatSession({
          modelRouter,
          taskId: activeTaskId,
          systemPrompt: effectiveSystem,
          peerId: healthyPeer.id,
          peerHost: healthyPeer.host,
          peerLabel: healthyPeer.label,
          ...(healthyPeer.modelId ? { modelId: healthyPeer.modelId } : {}),
          ...(priorHistoryOmittedCount > 0 ? { priorHistoryOmittedCount } : {}),
          sessionReadLocalOnly: () => host.isSessionLocalOnly(),
        });
        host.setRoutedSession({
          key: clusterRouteKey,
          session: clusterSession,
          label,
        });
        host.setRoutedStale(false);
        host.setRoutedSessionWasIsolated(true);
        if (priorSamePeerItems && priorSamePeerItems.length > 0) {
          clusterSession.setChatHistory([
            { type: "system", text: effectiveSystem },
            ...priorSamePeerItems,
          ]);
          host.setRoutedSessionSyncedCount(priorSamePeerItems.length);
        } else if (allowHistoryTransfer && history.length > 0) {
          const allowedHistory = await host.filterHistoryForCloud(
            history,
            "openai",
            "private-lan",
          );
          const sanitized = sanitizeHistoryForCloud(
            allowedHistory,
            options.home,
            options.userName,
          );
          clusterSession.setChatHistory([
            { type: "system", text: effectiveSystem },
            ...sanitized,
          ]);
          host.setRoutedSessionSyncedCount(sanitized.length);
        } else {
          host.setRoutedSessionSyncedCount(0);
        }
        options.onStatus({ stage: "ready", label });
        return clusterSession;
      }
    } catch {
      // Fail open to local engine when cluster store is locked or unavailable.
    }
  }
  clearRoutedSession(true);
  return host.nativeLocalSession(systemPrompt, { download: !heldBackHere });
}

/** Started over with the model kept in memory: same working space, new instructions. */
export function instructStaleSession(
  host: Pick<SessionManagerHost, "getHistoryRef">,
  loaded: Loaded,
  systemPrompt: string,
): void {
  const { LlamaChatSession } = loaded.llamaMod;
  const { sequence } = loaded;
  loaded.session = withToolAwareContextFit(
    (contextShift) =>
      new LlamaChatSession({ contextSequence: sequence, systemPrompt, contextShift }),
  );
  loaded.stale = false;
  const history = host.getHistoryRef();
  if (history.length > 0) {
    const system = loaded.session.getChatHistory().filter((item) => item.type === "system");
    loaded.session.setChatHistory([...system, ...history]);
  }
}

/**
 * Marks the end of her instructions and tools as a place the model can come back to.
 */
export async function anchorLoadedSession(
  host: Pick<SessionManagerHost, "getLoaded">,
  functions: ChatSessionModelFunctions,
  signal?: AbortSignal,
): Promise<void> {
  const loaded = host.getLoaded();
  if (!loaded || loaded.stale || !loaded.sequence.needsCheckpoints) return;
  // For measuring what the mark is worth: without it everything is as it was before.
  if (process.env["AI_CHAN_NO_ANCHOR"]) return;
  const { session, sequence } = loaded;
  const system = session.getChatHistory().filter((item) => item.type === "system");
  const instructionsKey = createHash("sha256").update(JSON.stringify(system)).digest("hex");
  const key = createHash("sha256")
    .update(instructionsKey)
    .update(
      JSON.stringify(
        Object.entries(functions).map(([name, tool]) => [name, tool.description, tool.params]),
      ),
    )
    .digest("hex");
  // Marked already. Asking again would itself drop the mark: the library steps one
  // token back before reading, which is one token before the copy that was kept.
  if (loaded.anchor === key) return;
  // Read on a session of its own that holds the instructions and nothing else, so
  // the conversation is never out of the real one's hands, whatever happens meanwhile.
  const { LlamaChatSession } = loaded.llamaMod;
  const alone = new LlamaChatSession({
    contextSequence: sequence,
    chatWrapper: session.chatWrapper,
    systemPrompt: "",
  });
  try {
    alone.setChatHistory(system);
    // Two places are marked. The first is after her instructions and before the
    // tools: when only the tools on offer change, she comes back to it and reads
    // the tools again, not the instructions. The second is after the tools.
    let start: Token[] | null = null;
    if (loaded.instructionsMark !== instructionsKey && loaded.instructionsMark !== "none") {
      start = instructionsAlone(alone, loaded.model, functions);
      if (start.length > 0) {
        await sequence.adaptStateToTokens(start, false);
        const have = sequence.nextTokenIndex;
        if (have < start.length) {
          await sequence.evaluateWithoutGeneratingNewTokens(start.slice(have));
        }
        if (signal?.aborted || host.getLoaded() !== loaded || loaded.stale || sequence.disposed)
          return;
        await takeNamedCheckpoint(sequence, "instructions");
        loaded.instructionsMark = instructionsKey;
      }
    }
    await alone.preloadPrompt("", { functions, ...(signal ? { signal } : {}) });
    // The model may have been put away, or the conversation started over, meanwhile.
    if (host.getLoaded() !== loaded || loaded.stale || sequence.disposed) return;
    // What was read as "the instructions alone" must be how the prompt really
    // starts. If the library wrote it otherwise, that mark is of no use: say so
    // once and go on with the second mark alone, as before.
    if (start !== null) {
      const held = sequence.contextTokens;
      if (start.some((token, index) => held[index] !== token)) {
        loaded.instructionsMark = "none";
        console.warn("[engine] the instructions could not be marked apart from the tools");
      }
    }
    await takeNamedCheckpoint(sequence, "tools");
    loaded.anchor = key;
  } catch (error) {
    // Going without only costs time later. Tried again with the next message.
    if (signal?.aborted !== true) {
      console.warn("[engine] could not mark the end of the instructions:", error);
    }
  } finally {
    alone.dispose();
  }
}

/**
 * A leaning away from (or towards) certain words for the model in memory.
 */
export function computeWordBias(
  host: Pick<SessionManagerHost, "getLoaded" | "getRoutedSession">,
  words: readonly { text: string; logit: number }[],
): { on: TokenBias; off: TokenBias } | null {
  const loaded = host.getLoaded();
  if (!loaded) {
    // When routed through ManagedLlamaServerBackend, return a lightweight word-bias carrier
    // that ManagedLlamaChatSession translates once per model via POST /tokenize (strictly when
    // enable_thinking === false), without eagerly importing node-llama-cpp.
    const routed = host.getRoutedSession()?.session as
      | (ChatSessionLike & { supportsWordLogitBias?: boolean })
      | undefined;
    if (routed?.supportsWordLogitBias) {
      const onCarrier: WordLogitBiasCarrier = {
        __astraWordLogitBias: words.map((entry) => ({ text: entry.text, logit: entry.logit })),
      };
      const offCarrier: WordLogitBiasCarrier = { __astraWordLogitBias: [] };
      return {
        on: onCarrier as unknown as TokenBias,
        off: offCarrier as unknown as TokenBias,
      };
    }
    return null;
  }
  if (loaded.bias) return loaded.bias;
  const { TokenBias } = loaded.llamaMod;
  const on = TokenBias.for(loaded.model);
  for (const { text, logit } of words) {
    const tokens = loaded.model.tokenize(text);
    // A word the model writes as several pieces is left alone: leaning on the pieces
    // would lean on every other word they are part of.
    if (tokens.length === 1 && tokens[0] !== undefined) on.set(tokens[0], { logit });
  }
  loaded.bias = { on, off: TokenBias.for(loaded.model) };
  return loaded.bias;
}
