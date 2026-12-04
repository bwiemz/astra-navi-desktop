import {
  buildStitchPrompt,
  DEFAULT_CASCADE_CONFIG,
  shouldEscalate,
  type CascadeConfig,
  type CascadeDecision,
  type PlannedToolCall,
} from "./cascade.ts";
import {
  DataRoutingPolicy,
  DataRoutingPolicyViolationError,
  type DataRoutingDecision,
} from "./dataRoutingPolicy.ts";
import { extractMemoryPathRefs, extractUrlCandidateFromRef } from "./exclusionPolicy.ts";
import { scrubTextForCloud } from "./hybridPipeline.ts";
import type { ProvenanceClass } from "./memory.ts";
import type { OfflineCoordinator } from "./offlineCoordinator.ts";
import {
  classifyInferenceEndpoint,
  type BeforeModelStepHook,
  type ChatSessionLike,
  type ChatSessionPromptOptions,
  type OpenAiServerPreset,
} from "./openaiBackend.ts";
import { listCloudModels } from "./providers/catalog.ts";
import { MlxAdapter } from "./providers/mlx.ts";
import { OpenAiAdapter } from "./providers/openai.ts";
import {
  isLocalOnlyLocality,
  type DataClassification,
  type ModelSpec,
  type ProviderAdapter,
  type ProviderCompletionRequest,
  type ProviderKind,
  type ProviderResponse,
} from "./providers/types.ts";

export interface ModelBinding {
  taskId: string;
  provider: ProviderKind;
  modelId: string;
  baseUrl?: string;
  preset?: OpenAiServerPreset;
  apiKeyRef?: string;
  pinnedAt: string;
}

export interface TaskRoutingContext {
  paths?: readonly string[];
  apps?: readonly string[];
  provenance?: readonly ProvenanceClass[];
  dataKinds?: readonly string[];
  strictPinned?: boolean;
}

export interface ResolvedTaskRoute {
  adapter: ProviderAdapter;
  binding: ModelBinding;
  decision: DataRoutingDecision;
  dataClassification: DataClassification;
  downgradedFrom?: {
    provider: ProviderKind;
    modelId: string;
    reason: string;
  };
}

export interface ModelRouterOptions {
  providers?: readonly ProviderAdapter[];
  dataRoutingPolicy?: DataRoutingPolicy;
  offlineCoordinator?: OfflineCoordinator;
  initialBindings?: readonly ModelBinding[];
  cascadeConfig?: CascadeConfig;
  escalationTarget?: { provider: ProviderKind; modelId: string };
  userAddress?: () => string;
  fetchImpl?: typeof fetch;
}

export function stripMemoriesForCloud(systemPrompt: string): string {
  return systemPrompt.replace(
    /<memories>[\s\S]*?<\/memories>/gi,
    "<memories>\n(excluded — off-machine model)\n</memories>",
  );
}

export function stripNotesForCloud(promptText: string): string {
  return promptText.replace(
    /\n*\[your notes\](?:\s*\(from your own memory;[^)]*\))?[\s\S]*?(?=\n+\[form\]|$)/gi,
    "",
  );
}

class CascadeAwareSession implements ChatSessionLike {
  private readonly primary: ChatSessionLike;
  private readonly escalateSessionFactory?: (input: {
    text: string;
    primaryReply: string;
    toolResults: readonly { tool: string; result: string }[];
  }) => Promise<{
    session: ChatSessionLike;
    targetLabel: string;
    leavesMachine: boolean;
  } | null>;
  private readonly cascadeConfig: CascadeConfig;
  private readonly userAddress?: () => string;

  constructor(
    primary: ChatSessionLike,
    cascadeConfig: CascadeConfig,
    escalateSessionFactory?: (input: {
      text: string;
      primaryReply: string;
      toolResults: readonly { tool: string; result: string }[];
    }) => Promise<{ session: ChatSessionLike; targetLabel: string; leavesMachine: boolean } | null>,
    userAddress?: () => string,
  ) {
    this.primary = primary;
    this.cascadeConfig = cascadeConfig;
    this.escalateSessionFactory = escalateSessionFactory;
    this.userAddress = userAddress;
  }

  getChatHistory() {
    return this.primary.getChatHistory();
  }

  setChatHistory(items: ReturnType<ChatSessionLike["getChatHistory"]>): void {
    this.primary.setChatHistory(items);
  }

  async prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
    const primaryReply = await this.primary.prompt(text, options);
    if (!this.cascadeConfig.enabled || !this.escalateSessionFactory) {
      return primaryReply;
    }

    const history = this.primary.getChatHistory();
    const lastModel = [...history].reverse().find((h) => h.type === "model");
    const plannedToolCalls: PlannedToolCall[] = [];
    const toolResults: { tool: string; result: string }[] = [];
    if (lastModel && lastModel.type === "model") {
      for (const part of lastModel.response) {
        if (typeof part === "object" && part.type === "functionCall") {
          plannedToolCalls.push({ tool: part.name, args: part.params as Record<string, unknown> });
          toolResults.push({
            tool: part.name,
            result:
              typeof part.result === "string" ? part.result : JSON.stringify(part.result ?? ""),
          });
        }
      }
    }

    const decision: CascadeDecision = shouldEscalate(
      {
        text,
        plannedToolCalls,
      },
      this.cascadeConfig,
    );
    if (!decision.escalate) {
      return primaryReply;
    }

    const target = await this.escalateSessionFactory({ text, primaryReply, toolResults });
    if (!target) {
      return primaryReply;
    }

    try {
      if (!target.leavesMachine) {
        target.session.setChatHistory(history.slice(0, -1));
      }
      const safeText = target.leavesMachine ? stripNotesForCloud(text) : text;
      const rawStitchedPrompt = buildStitchPrompt(
        safeText,
        primaryReply,
        toolResults,
        this.userAddress?.(),
      );
      const stitchedPrompt = target.leavesMachine
        ? scrubTextForCloud(rawStitchedPrompt)
        : rawStitchedPrompt;
      const escalatedReply = await target.session.prompt(stitchedPrompt, options);
      if (!target.leavesMachine) {
        this.primary.setChatHistory(target.session.getChatHistory());
      } else {
        const systemItems = history.filter((item) => item.type === "system");
        const escalatedTurns = target.session.getChatHistory().filter((item) => item.type !== "system");
        this.primary.setChatHistory([...systemItems, ...history.slice(0, -1).filter((item) => item.type !== "system"), ...escalatedTurns]);
      }
      return escalatedReply || primaryReply;
    } finally {
      target.session.dispose();
    }
  }

  decide(
    options: unknown,
    extra?: {
      functions?: ChatSessionPromptOptions["functions"];
      signal?: AbortSignal;
      beforeModelStep?: BeforeModelStepHook;
    },
  ) {
    return this.primary.decide(options, extra);
  }

  dispose(): void {
    this.primary.dispose();
  }
}

export class ModelRouter {
  private readonly providers = new Map<ProviderKind, ProviderAdapter>();
  private readonly scopedAdapters = new Map<string, ProviderAdapter>();
  private readonly bindings = new Map<string, ModelBinding>();
  private readonly dataRoutingPolicy: DataRoutingPolicy;
  private readonly offlineCoordinator?: OfflineCoordinator;
  private cascadeConfig: CascadeConfig;
  private escalationTarget?: { provider: ProviderKind; modelId: string };
  private readonly userAddress?: () => string;
  private readonly fetchImpl?: typeof fetch;

  constructor(options: ModelRouterOptions = {}) {
    this.dataRoutingPolicy = options.dataRoutingPolicy ?? new DataRoutingPolicy();
    this.offlineCoordinator = options.offlineCoordinator;
    this.cascadeConfig = options.cascadeConfig ?? { ...DEFAULT_CASCADE_CONFIG };
    this.escalationTarget = options.escalationTarget;
    this.userAddress = options.userAddress;
    this.fetchImpl = options.fetchImpl;

    for (const adapter of options.providers ?? []) {
      this.providers.set(adapter.id, adapter);
    }
    for (const binding of options.initialBindings ?? []) {
      this.bindings.set(binding.taskId, { ...binding });
    }
  }

  registerProvider(adapter: ProviderAdapter): void {
    this.providers.set(adapter.id, adapter);
    for (const key of this.scopedAdapters.keys()) {
      if (key.startsWith(`${adapter.id}:`)) {
        this.scopedAdapters.delete(key);
      }
    }
  }

  unregisterProvider(kind: ProviderKind): boolean {
    const removed = this.providers.delete(kind);
    for (const key of this.scopedAdapters.keys()) {
      if (key.startsWith(`${kind}:`)) {
        this.scopedAdapters.delete(key);
      }
    }
    return removed;
  }

  private resolveScopedAdapter(registered: ProviderAdapter, binding: ModelBinding): ProviderAdapter {
    if (binding.provider === "openai" && registered instanceof OpenAiAdapter) {
      const cfg = registered.getEndpointConfig();
      const targetBase = binding.baseUrl?.trim();
      const targetPreset = binding.preset;
      const baseChanged = Boolean(targetBase && targetBase !== cfg.baseUrl && targetBase !== cfg.apiBaseUrl);
      const presetChanged = Boolean(targetPreset && targetPreset !== cfg.preset);
      if (!baseChanged && !presetChanged) {
        return registered;
      }
      const cacheKey = `openai:${targetBase ?? cfg.baseUrl}:${targetPreset ?? cfg.preset}:${binding.modelId}`;
      const existing = this.scopedAdapters.get(cacheKey);
      if (existing) return existing;
      const created = registered.withOverrides({
        ...(targetBase ? { baseUrl: targetBase } : {}),
        ...(targetPreset ? { preset: targetPreset } : {}),
        model: binding.modelId,
      });
      this.scopedAdapters.set(cacheKey, created);
      return created;
    }

    if (binding.provider === "mlx" && registered instanceof MlxAdapter && binding.baseUrl?.trim()) {
      const targetBase = binding.baseUrl.trim();
      const currentBase = registered.getBaseUrl().replace(/\/+$/, "");
      if (targetBase.replace(/\/+$/, "") === currentBase) {
        return registered;
      }
      const cacheKey = `mlx:${targetBase}:${binding.modelId}`;
      const existing = this.scopedAdapters.get(cacheKey);
      if (existing) return existing;
      const created = registered.withOverrides({
        baseUrl: targetBase,
        modelId: binding.modelId,
      });
      this.scopedAdapters.set(cacheKey, created);
      return created;
    }

    return registered;
  }

  getProvider(kind: ProviderKind): ProviderAdapter | undefined {
    return this.providers.get(kind);
  }

  getDataRoutingPolicy(): DataRoutingPolicy {
    return this.dataRoutingPolicy;
  }

  setCascadeConfig(config: Partial<CascadeConfig>, target?: { provider: ProviderKind; modelId: string }): void {
    this.cascadeConfig = { ...this.cascadeConfig, ...config };
    if (target) this.escalationTarget = target;
  }

  getCascadeConfig(): CascadeConfig {
    return { ...this.cascadeConfig };
  }

  bindTask(input: {
    taskId: string;
    provider: ProviderKind;
    modelId: string;
    baseUrl?: string;
    preset?: OpenAiServerPreset;
    apiKeyRef?: string;
  }): ModelBinding {
    const taskId = input.taskId.trim() || "default";
    const binding: ModelBinding = {
      taskId,
      provider: input.provider,
      modelId: input.modelId.trim() || "auto",
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
      ...(input.preset ? { preset: input.preset } : {}),
      ...(input.apiKeyRef ? { apiKeyRef: input.apiKeyRef } : {}),
      pinnedAt: new Date().toISOString(),
    };
    this.bindings.set(taskId, binding);
    return { ...binding };
  }

  unbindTask(taskId: string): boolean {
    if (taskId === "default") return false;
    return this.bindings.delete(taskId);
  }

  getDirectBinding(taskId = "default"): ModelBinding | undefined {
    const key = taskId.trim() || "default";
    const direct = this.bindings.get(key);
    return direct ? { ...direct } : undefined;
  }

  getExplicitBinding(taskId = "default"): ModelBinding | undefined {
    const key = taskId.trim() || "default";
    const direct = this.bindings.get(key);
    if (direct) return { ...direct };
    const def = this.bindings.get("default");
    return def ? { ...def, taskId: key } : undefined;
  }

  restoreDirectBinding(taskId: string, previous: ModelBinding | undefined): void {
    const key = taskId.trim() || "default";
    if (previous) {
      this.bindings.set(key, { ...previous });
    } else {
      this.bindings.delete(key);
    }
  }

  getBinding(taskId = "default"): ModelBinding {
    const direct = this.bindings.get(taskId);
    if (direct) return { ...direct };
    const def = this.bindings.get("default");
    if (def) return { ...def, taskId };
    return {
      taskId,
      provider: "local-llama",
      modelId: "auto",
      pinnedAt: new Date(0).toISOString(),
    };
  }

  listBindings(): ModelBinding[] {
    return [...this.bindings.values()].map((b) => ({ ...b }));
  }

  listCatalog(provider?: ProviderKind): {
    cloud: ModelSpec[];
    registeredProviders: ProviderKind[];
    bindings: ModelBinding[];
  } {
    return {
      cloud: listCloudModels(provider),
      registeredProviders: [...this.providers.keys()],
      bindings: this.listBindings(),
    };
  }

  private pickLocalFallbackAdapter(): ProviderAdapter | undefined {
    const localLlama = this.providers.get("local-llama");
    if (localLlama) return localLlama;
    const mlx = this.providers.get("mlx");
    if (mlx) return mlx;
    for (const adapter of this.providers.values()) {
      if (isLocalOnlyLocality(adapter.locality)) return adapter;
    }
    return undefined;
  }

  private resolveExplicitLoopbackOpenAi(binding: ModelBinding): ProviderAdapter | undefined {
    if (binding.provider !== "openai") return undefined;
    const targetBase = binding.baseUrl?.trim();
    if (!targetBase) return undefined;
    const checked = classifyInferenceEndpoint(targetBase);
    if (!checked.ok || checked.leavesMachine || checked.scope !== "local-loopback") {
      return undefined;
    }
    const cacheKey = `openai-loopback:${targetBase}:${binding.preset ?? "custom"}:${binding.modelId}`;
    const existing = this.scopedAdapters.get(cacheKey);
    if (existing) return existing;
    const created = new OpenAiAdapter({
      baseUrl: targetBase,
      model: binding.modelId,
      apiKey: "",
      preset: binding.preset ?? "custom",
      fetchImpl: this.fetchImpl,
    });
    this.scopedAdapters.set(cacheKey, created);
    return created;
  }

  resolveForTask(taskId = "default", context: TaskRoutingContext = {}): ResolvedTaskRoute {
    const binding = this.getBinding(taskId);
    const registered = this.providers.get(binding.provider);
    const preferred = registered
      ? this.resolveScopedAdapter(registered, binding)
      : this.resolveExplicitLoopbackOpenAi(binding);
    if (!preferred) {
      const localFallback = this.pickLocalFallbackAdapter();
      if (!localFallback || context.strictPinned) {
        throw new Error(`Provider "${binding.provider}" is not registered for task "${taskId}".`);
      }
      const decision = this.dataRoutingPolicy.evaluate({
        paths: context.paths,
        apps: context.apps,
        provenance: context.provenance,
        dataKinds: context.dataKinds,
        targetProvider: localFallback.id,
        targetLocality: localFallback.locality,
      });
      return {
        adapter: localFallback,
        binding: { ...binding, provider: localFallback.id, modelId: "auto" },
        decision,
        dataClassification: decision.mode === "local-only" ? "local-only" : "workspace",
        downgradedFrom: {
          provider: binding.provider,
          modelId: binding.modelId,
          reason: `Provider "${binding.provider}" unavailable; fell back to ${localFallback.id}.`,
        },
      };
    }

    const decision = this.dataRoutingPolicy.evaluate({
      paths: context.paths,
      apps: context.apps,
      provenance: context.provenance,
      dataKinds: context.dataKinds,
      targetProvider: preferred.id,
      targetLocality: preferred.locality,
    });

    const offlineBlocked =
      this.offlineCoordinator !== undefined &&
      !this.offlineCoordinator.isProviderLocalityAvailable(preferred.locality);

    if (!decision.allowed || offlineBlocked) {
      if (context.strictPinned) {
        if (!decision.allowed) {
          throw new DataRoutingPolicyViolationError(decision, preferred.locality, preferred.id);
        }
        throw new Error(
          `Offline reduced mode blocks non-local provider "${preferred.id}" (${preferred.locality}) for task "${taskId}".`,
        );
      }

      const localFallback = this.pickLocalFallbackAdapter();
      if (!localFallback) {
        if (!decision.allowed) {
          throw new DataRoutingPolicyViolationError(decision, preferred.locality, preferred.id);
        }
        throw new Error("Offline reduced mode active and no local provider adapter is registered.");
      }

      const fallbackDecision = this.dataRoutingPolicy.evaluate({
        paths: context.paths,
        apps: context.apps,
        provenance: context.provenance,
        dataKinds: context.dataKinds,
        targetProvider: localFallback.id,
        targetLocality: localFallback.locality,
      });
      if (!fallbackDecision.allowed) {
        throw new DataRoutingPolicyViolationError(
          fallbackDecision,
          localFallback.locality,
          localFallback.id,
        );
      }
      const downgradeReason = !decision.allowed
        ? decision.reason
        : "Offline reduced mode active; downgraded to local execution.";
      return {
        adapter: localFallback,
        binding: {
          ...binding,
          provider: localFallback.id,
          modelId: localFallback.id === "local-llama" ? "auto" : localFallback.getModelSpec("").modelId,
        },
        decision: fallbackDecision,
        dataClassification: fallbackDecision.mode === "local-only" ? "local-only" : "workspace",
        downgradedFrom: {
          provider: preferred.id,
          modelId: binding.modelId,
          reason: downgradeReason,
        },
      };
    }

    return {
      adapter: preferred,
      binding,
      decision,
      dataClassification: decision.mode === "local-only" ? "local-only" : "workspace",
    };
  }

  async dispatch(
    request: ProviderCompletionRequest &
      TaskRoutingContext & {
        providerOverride?: ProviderKind;
        allowFallback?: boolean;
      },
  ): Promise<ProviderResponse> {
    if (request.providerOverride) {
      const target = this.providers.get(request.providerOverride);
      if (!target) {
        throw new Error(`Provider "${request.providerOverride}" is not registered.`);
      }
      const decision = await this.dataRoutingPolicy.evaluateAsync({
        paths: request.paths,
        apps: request.apps,
        provenance: request.provenance,
        dataKinds: request.dataKinds,
        targetProvider: target.id,
        targetLocality: target.locality,
      });
      if (!decision.allowed) {
        throw new DataRoutingPolicyViolationError(decision, target.locality, target.id);
      }
      if (
        request.dataClassification === "local-only" &&
        !isLocalOnlyLocality(target.locality)
      ) {
        throw new DataRoutingPolicyViolationError(
          {
            allowed: false,
            mode: "local-only",
            reason: "Explicit local-only classification cannot leave device.",
          },
          target.locality,
          target.id,
        );
      }
      if (
        this.offlineCoordinator &&
        !this.offlineCoordinator.isProviderLocalityAvailable(target.locality)
      ) {
        throw new Error(
          `Offline reduced mode blocks dispatch to "${target.id}" (${target.locality}).`,
        );
      }
      return target.complete(request);
    }

    const route = this.resolveForTask(request.taskId, {
      paths: request.paths,
      apps: request.apps,
      provenance: request.provenance,
      dataKinds: request.dataKinds,
      strictPinned: request.allowFallback === false,
    });
    // Fail-closed async symlink verification before dispatch.
    await this.dataRoutingPolicy.assertAllowedAsync({
      paths: request.paths,
      apps: request.apps,
      provenance: request.provenance,
      dataKinds: request.dataKinds,
      targetProvider: route.adapter.id,
      targetLocality: route.adapter.locality,
    });
    return route.adapter.complete({
      ...request,
      modelId: request.modelId ?? route.binding.modelId,
      dataClassification:
        route.decision.mode === "local-only" ? "local-only" : request.dataClassification,
    });
  }

  createSessionForTask(options: {
    taskId: string;
    systemPrompt: string;
    context?: TaskRoutingContext;
  }): { session: ChatSessionLike; route: ResolvedTaskRoute } {
    const route = this.resolveForTask(options.taskId, options.context);
    const primary = route.adapter.createSession({
      taskId: options.taskId,
      modelId: route.binding.modelId,
      systemPrompt: options.systemPrompt,
      dataClassification: route.dataClassification,
    });

    if (!this.cascadeConfig.enabled || !this.escalationTarget) {
      return { session: primary, route };
    }

    const escTarget = this.escalationTarget;
    const wrapped = new CascadeAwareSession(
      primary,
      this.cascadeConfig,
      async (escalationInput) => {
        const targetAdapter = this.providers.get(escTarget.provider);
        if (!targetAdapter) return null;
        const dynamicPaths = new Set<string>(options.context?.paths ?? []);
        const dynamicUrls = new Set<string>();
        const sources = [
          escalationInput.text,
          escalationInput.primaryReply,
          ...escalationInput.toolResults.map((t) => `${t.tool} ${t.result}`),
        ];
        for (const src of sources) {
          for (const ref of extractMemoryPathRefs({ sourceExcerpt: src })) {
            if (ref.isUrlField) {
              dynamicUrls.add(ref.ref);
            } else {
              dynamicPaths.add(ref.ref);
              const urlCand = extractUrlCandidateFromRef(ref.ref);
              if (urlCand) dynamicUrls.add(urlCand);
            }
          }
        }
        const decision = await this.dataRoutingPolicy.evaluateAsync({
          paths: [...dynamicPaths],
          urls: [...dynamicUrls],
          apps: options.context?.apps,
          provenance: options.context?.provenance,
          dataKinds: options.context?.dataKinds,
          targetProvider: targetAdapter.id,
          targetLocality: targetAdapter.locality,
        });
        if (!decision.allowed) return null;
        if (
          this.offlineCoordinator &&
          !this.offlineCoordinator.isProviderLocalityAvailable(targetAdapter.locality)
        ) {
          return null;
        }
        const leavesMachine = !isLocalOnlyLocality(targetAdapter.locality);
        return {
          targetLabel: `${targetAdapter.id}:${escTarget.modelId}`,
          leavesMachine,
          session: targetAdapter.createSession({
            taskId: options.taskId,
            modelId: escTarget.modelId,
            systemPrompt: leavesMachine
              ? scrubTextForCloud(stripMemoriesForCloud(options.systemPrompt))
              : options.systemPrompt,
            dataClassification: decision.mode === "local-only" ? "local-only" : "workspace",
          }),
        };
      },
      this.userAddress,
    );

    return { session: wrapped, route };
  }
}
