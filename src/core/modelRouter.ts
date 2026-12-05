import type { ChatHistoryItem } from "node-llama-cpp";
import {
  buildStitchPrompt,
  DEFAULT_CASCADE_CONFIG,
  EscalationRefusedError,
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
import {
  collectOffMachinePrivacySignals,
  ExclusionPolicy,
  findExclusionPolicyViolation,
  type PrivacySignalBuckets,
} from "./exclusionPolicy.ts";
import { scrubTextForCloud } from "./hybridPipeline.ts";
import type { ProvenanceClass } from "./memory.ts";
import {
  adapterCallTarget,
  gateSessionSteps,
  noGateRefusal,
  OffMachineRefusedError,
  type ModelCallGate,
  type ModelCallPurpose,
} from "./modelCallGate.ts";
import type { OfflineCoordinator } from "./offlineCoordinator.ts";
import { LOCAL_ONLY_RESULT_TOOLS } from "./permissions.ts";
import {
  classifyInferenceEndpoint,
  providerSendsToBindingBaseUrl,
  scrubJsonValueStrings,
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
  type ProviderLocality,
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
  urls?: readonly string[];
  titles?: readonly string[];
  provenance?: readonly ProvenanceClass[];
  dataKinds?: readonly string[];
  dataClassification?: DataClassification;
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
    /**
     * Where the bound model runs, when its provider is registered. Absent when the bound
     * provider is not available at all: then nothing was held back, there was nowhere to send.
     */
    locality?: ProviderLocality;
  };
}

export interface ModelRouterOptions {
  providers?: readonly ProviderAdapter[];
  dataRoutingPolicy?: DataRoutingPolicy;
  exclusionPolicy?: ExclusionPolicy;
  offlineCoordinator?: OfflineCoordinator;
  initialBindings?: readonly ModelBinding[];
  cascadeConfig?: CascadeConfig;
  escalationTarget?: { provider: ProviderKind; modelId: string };
  userAddress?: () => string;
  home?: string;
  userName?: string;
  fetchImpl?: typeof fetch;
  /**
   * The consent gate a call off this machine must pass (see `modelCallGate.ts`). Without one
   * the router sends nothing off this computer: `dispatch` refuses, and so does a session it
   * hands out unless its caller checks consent at each step itself.
   */
  modelCallGate?: ModelCallGate;
}

/** Fired when a task's binding is set to something else or taken away. */
export type BindingsChangedListener = (taskId: string) => void;

function sameBinding(a: ModelBinding | undefined, b: ModelBinding | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    a.provider === b.provider &&
    a.modelId === b.modelId &&
    (a.baseUrl ?? "") === (b.baseUrl ?? "") &&
    (a.preset ?? "") === (b.preset ?? "") &&
    (a.apiKeyRef ?? "") === (b.apiKeyRef ?? "")
  );
}

/** `extra` added to `base`: every list joined, nothing in `base` taken away. */
function mergeRoutingContext(
  base: TaskRoutingContext,
  extra: TaskRoutingContext | undefined,
): TaskRoutingContext {
  if (!extra) return base;
  const join = <T>(a: readonly T[] | undefined, b: readonly T[] | undefined): T[] | undefined =>
    a === undefined && b === undefined ? undefined : [...new Set([...(a ?? []), ...(b ?? [])])];
  const merged: TaskRoutingContext = { ...base };
  const paths = join(base.paths, extra.paths);
  const apps = join(base.apps, extra.apps);
  const urls = join(base.urls, extra.urls);
  const titles = join(base.titles, extra.titles);
  const provenance = join(base.provenance, extra.provenance);
  const dataKinds = join(base.dataKinds, extra.dataKinds);
  if (paths) merged.paths = paths;
  if (apps) merged.apps = apps;
  if (urls) merged.urls = urls;
  if (titles) merged.titles = titles;
  if (provenance) merged.provenance = provenance;
  if (dataKinds) merged.dataKinds = dataKinds;
  if (extra.dataClassification === "local-only") merged.dataClassification = "local-only";
  return merged;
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

interface EscalationInput {
  text: string;
  primaryReply: string;
  toolResults: readonly { tool: string; result: string }[];
  /**
   * The session has read something that stays on this computer (a memory, a connector
   * record...), in this turn or an earlier one: any reply of it may quote that.
   */
  sessionReadLocalOnly: boolean;
}

type EscalationSessionFactory = (input: EscalationInput) => Promise<{
  session: ChatSessionLike;
  targetLabel: string;
  leavesMachine: boolean;
} | null>;

/** True when a history item records a call to a tool whose result stays on this computer. */
function callsLocalOnlyTool(item: ChatHistoryItem): boolean {
  return (
    item.type === "model" &&
    item.response.some(
      (part) =>
        typeof part === "object" &&
        part.type === "functionCall" &&
        LOCAL_ONLY_RESULT_TOOLS.has(part.name),
    )
  );
}

class CascadeAwareSession implements ChatSessionLike {
  private readonly primary: ChatSessionLike;
  private readonly escalateSessionFactory?: EscalationSessionFactory;
  private readonly cascadeConfig: CascadeConfig;
  private readonly userAddress?: () => string;
  private readonly home?: string;
  private readonly userName?: string;
  private readonly isSessionLocalOnly?: () => boolean;
  /** Set once any turn of this session ran a local-only tool; cleared with its history. */
  private readLocalOnly = false;

  constructor(
    primary: ChatSessionLike,
    cascadeConfig: CascadeConfig,
    escalateSessionFactory?: EscalationSessionFactory,
    userAddress?: () => string,
    home?: string,
    userName?: string,
    isSessionLocalOnly?: () => boolean,
  ) {
    this.primary = primary;
    this.isSessionLocalOnly = isSessionLocalOnly;
    this.cascadeConfig = cascadeConfig;
    this.escalateSessionFactory = escalateSessionFactory;
    this.userAddress = userAddress;
    this.home = home;
    this.userName = userName;
  }

  getChatHistory() {
    return this.primary.getChatHistory();
  }

  setChatHistory(items: ReturnType<ChatSessionLike["getChatHistory"]>): void {
    // A new conversation starts afresh; carried-over turns are checked when it escalates.
    if (items.every((item) => item.type === "system")) this.readLocalOnly = false;
    this.primary.setChatHistory(items);
  }

  async prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
    const primaryReply = await this.primary.prompt(text, options);
    if (!this.cascadeConfig.enabled || !this.escalateSessionFactory) {
      return primaryReply;
    }

    const history = this.primary.getChatHistory();
    // What an earlier turn recalled may be repeated in this turn's reply, which a stitched
    // escalation hands on: so the whole session counts, not only this turn's tool calls.
    if (history.some(callsLocalOnlyTool)) this.readLocalOnly = true;
    const sessionReadLocalOnly = this.readLocalOnly || this.isSessionLocalOnly?.() === true;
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

    const target = await this.escalateSessionFactory({
      text,
      primaryReply,
      toolResults,
      sessionReadLocalOnly,
    });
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
        ? scrubTextForCloud(rawStitchedPrompt, new Map(), this.home, this.userName)
        : rawStitchedPrompt;
      let escalatedReply: string;
      try {
        escalatedReply = await target.session.prompt(stitchedPrompt, options);
      } catch (error) {
        // Refused before anything was sent (no consent for that model): the reply already
        // given stands.
        if (error instanceof EscalationRefusedError || error instanceof OffMachineRefusedError) {
          return primaryReply;
        }
        throw error;
      }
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

/** Why a binding for `provider` cannot carry an address of its own (`baseUrl`). */
export function unusedBindingBaseUrlMessage(provider: ProviderKind): string {
  if (provider === "anthropic" || provider === "gemini") {
    return `A ${provider} binding cannot have a baseUrl of its own: ${provider} requests always go to providers.${provider}.baseUrl, the address its key was configured for. Change that setting instead.`;
  }
  return `A ${provider} binding cannot have a baseUrl: ${provider} is the built-in model on this computer. To use a model server, bind openai or mlx with that baseUrl.`;
}

export class ModelRouter {
  private readonly providers = new Map<ProviderKind, ProviderAdapter>();
  private readonly scopedAdapters = new Map<string, ProviderAdapter>();
  private readonly bindings = new Map<string, ModelBinding>();
  private readonly dataRoutingPolicy: DataRoutingPolicy;
  private exclusionPolicy: ExclusionPolicy;
  private readonly offlineCoordinator?: OfflineCoordinator;
  private cascadeConfig: CascadeConfig;
  private escalationTarget?: { provider: ProviderKind; modelId: string };
  private readonly userAddress?: () => string;
  private readonly home?: string;
  private readonly userName?: string;
  private readonly fetchImpl?: typeof fetch;
  private modelCallGate?: ModelCallGate;
  private readonly bindingListeners = new Set<BindingsChangedListener>();

  constructor(options: ModelRouterOptions = {}) {
    this.dataRoutingPolicy = options.dataRoutingPolicy ?? new DataRoutingPolicy();
    this.exclusionPolicy =
      options.exclusionPolicy ??
      new ExclusionPolicy({
        home: this.dataRoutingPolicy.getHome(),
        workspace: this.dataRoutingPolicy.getWorkspace(),
      });
    this.offlineCoordinator = options.offlineCoordinator;
    this.cascadeConfig = options.cascadeConfig ?? { ...DEFAULT_CASCADE_CONFIG };
    this.escalationTarget = options.escalationTarget;
    this.userAddress = options.userAddress;
    this.home = options.home ?? this.dataRoutingPolicy.getHome();
    this.userName = options.userName;
    this.fetchImpl = options.fetchImpl;
    this.modelCallGate = options.modelCallGate;

    for (const adapter of options.providers ?? []) {
      this.providers.set(adapter.id, adapter);
    }
    for (const binding of options.initialBindings ?? []) {
      this.bindings.set(binding.taskId, { ...binding });
    }
  }

  /** Attaches the consent gate every call off this machine must pass; see `ModelRouterOptions`. */
  setModelCallGate(gate: ModelCallGate | undefined): void {
    this.modelCallGate = gate;
  }

  getModelCallGate(): ModelCallGate | undefined {
    return this.modelCallGate;
  }

  /** Calls `listener` whenever a task's binding is changed or taken away; returns the unsubscribe. */
  onBindingsChanged(listener: BindingsChangedListener): () => void {
    this.bindingListeners.add(listener);
    return () => this.bindingListeners.delete(listener);
  }

  private bindingChanged(taskId: string): void {
    for (const listener of [...this.bindingListeners]) {
      try {
        listener(taskId);
      } catch (error) {
        console.warn("[router] a binding listener failed:", error);
      }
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

  setExclusionPolicy(exclusionPolicy: ExclusionPolicy | undefined): void {
    this.exclusionPolicy =
      exclusionPolicy ??
      new ExclusionPolicy({
        home: this.dataRoutingPolicy.getHome(),
        workspace: this.dataRoutingPolicy.getWorkspace(),
      });
  }

  getExclusionPolicy(): ExclusionPolicy {
    return this.exclusionPolicy;
  }

  private scrubRequestForOffMachine<T extends ProviderCompletionRequest>(
    request: T,
    target: ProviderAdapter,
  ): T {
    // What a local-only tool returned (a memory, a connector record, a notification) is
    // not sent off this machine at all, scrubbed or not: as on every other path.
    for (const item of request.messages) {
      if ("role" in item || item.type !== "model") continue;
      for (const part of item.response) {
        if (
          typeof part === "object" &&
          part.type === "functionCall" &&
          LOCAL_ONLY_RESULT_TOOLS.has(part.name)
        ) {
          throw new DataRoutingPolicyViolationError(
            {
              allowed: false,
              mode: "local-only",
              reason: `What ${part.name} returned stays on this computer.`,
              matchedRuleId: "local-only-tool-result",
            },
            target.locality,
            target.id,
          );
        }
      }
    }
    const scrub = (raw: string): string =>
      scrubTextForCloud(raw, new Map(), this.home, this.userName);
    const scrubbedSystem =
      typeof request.systemPrompt === "string"
        ? scrub(stripMemoriesForCloud(request.systemPrompt))
        : request.systemPrompt;
    const scrubbedMessages = request.messages.map((item) => {
      if ("role" in item) {
        const cleaned =
          item.role === "system" ? stripMemoriesForCloud(item.content) : stripNotesForCloud(item.content);
        return { ...item, content: scrub(cleaned) };
      }
      if (item.type === "system") {
        return {
          ...item,
          text: typeof item.text === "string" ? scrub(stripMemoriesForCloud(item.text)) : item.text,
        };
      }
      if (item.type === "user") {
        return {
          ...item,
          text: typeof item.text === "string" ? scrub(stripNotesForCloud(item.text)) : item.text,
        };
      }
      if (item.type === "model") {
        return {
          ...item,
          // A tool call's arguments and result are scrubbed like the text around them.
          response: item.response.map((part) =>
            typeof part === "string"
              ? scrub(part)
              : part.type === "functionCall"
                ? {
                    ...part,
                    params: scrubJsonValueStrings(part.params, scrub),
                    result: scrubJsonValueStrings(part.result, scrub),
                  }
                : part,
          ),
        };
      }
      return item;
    }) as ChatHistoryItem[] | T["messages"];
    return {
      ...request,
      ...(scrubbedSystem !== undefined ? { systemPrompt: scrubbedSystem } : {}),
      messages: scrubbedMessages,
    };
  }

  setCascadeConfig(config: Partial<CascadeConfig>, target?: { provider: ProviderKind; modelId: string }): void {
    this.cascadeConfig = { ...this.cascadeConfig, ...config };
    if (target) this.escalationTarget = target;
  }

  /** The model a cascade escalates to, when one is set. */
  getEscalationTarget(): { provider: ProviderKind; modelId: string } | undefined {
    return this.escalationTarget ? { ...this.escalationTarget } : undefined;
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
    // An address the provider would not send to is refused, not kept: shown on the badge
    // and in the consent question, it would name a host the request never goes to.
    const baseUrl = input.baseUrl?.trim();
    if (baseUrl && !providerSendsToBindingBaseUrl(input.provider)) {
      throw new Error(unusedBindingBaseUrlMessage(input.provider));
    }
    const taskId = input.taskId.trim() || "default";
    const binding: ModelBinding = {
      taskId,
      provider: input.provider,
      modelId: input.modelId.trim() || "auto",
      ...(baseUrl ? { baseUrl } : {}),
      ...(input.preset ? { preset: input.preset } : {}),
      ...(input.apiKeyRef ? { apiKeyRef: input.apiKeyRef } : {}),
      pinnedAt: new Date().toISOString(),
    };
    const changed = !sameBinding(this.bindings.get(taskId), binding);
    this.bindings.set(taskId, binding);
    if (changed) this.bindingChanged(taskId);
    return { ...binding };
  }

  /**
   * Takes a task's binding away. Unbinding "default" is allowed: tasks without a binding
   * of their own then use her local model again (see `getBinding`).
   */
  unbindTask(taskId: string): boolean {
    const key = taskId.trim() || "default";
    const removed = this.bindings.delete(key);
    if (removed) this.bindingChanged(key);
    return removed;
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
    const changed = !sameBinding(this.bindings.get(key), previous);
    if (previous) {
      this.bindings.set(key, { ...previous });
    } else {
      this.bindings.delete(key);
    }
    if (changed) this.bindingChanged(key);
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

  /**
   * The adapter the task's binding (or the default binding) points at, with the binding's
   * address and preset applied; undefined when that provider is not registered. No data
   * routing policy is applied: callers that send content still check it themselves.
   */
  boundAdapterForTask(
    taskId = "default",
  ): { adapter: ProviderAdapter; binding: ModelBinding } | undefined {
    const binding = this.getBinding(taskId.trim() || "default");
    const registered = this.providers.get(binding.provider);
    const adapter = registered
      ? this.resolveScopedAdapter(registered, binding)
      : this.resolveExplicitLoopbackOpenAi(binding);
    return adapter ? { adapter, binding } : undefined;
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

  /**
   * The local adapter work is moved to when it may not go where it is bound. Only one that
   * can answer as it is: a local model not yet on disk is never fetched for work the user
   * did not route to it, so with none ready the work is refused instead.
   */
  private pickLocalFallbackAdapter(): ProviderAdapter | undefined {
    const ready = (adapter: ProviderAdapter | undefined): adapter is ProviderAdapter =>
      adapter !== undefined && adapter.readyWithoutDownload?.() !== false;
    const localLlama = this.providers.get("local-llama");
    // Her own model is where such work goes. Not here yet, the work is refused: it is not
    // handed instead to whatever may be listening on a default local port (MLX's, say).
    if (localLlama) return ready(localLlama) ? localLlama : undefined;
    const mlx = this.providers.get("mlx");
    if (ready(mlx)) return mlx;
    for (const adapter of this.providers.values()) {
      if (isLocalOnlyLocality(adapter.locality) && ready(adapter)) return adapter;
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
    return this.resolveForBinding(this.getBinding(taskId), context);
  }

  /**
   * `resolveForTask` for a binding given here instead of the one stored for its task: a
   * one-off model for one turn is routed this way, and no binding is changed for it.
   */
  resolveForBinding(binding: ModelBinding, context: TaskRoutingContext = {}): ResolvedTaskRoute {
    const { taskId } = binding;
    const registered = this.providers.get(binding.provider);
    const preferred = registered
      ? this.resolveScopedAdapter(registered, binding)
      : this.resolveExplicitLoopbackOpenAi(binding);
    const effectiveDataKinds =
      context.dataClassification === "local-only" &&
      !(context.dataKinds ?? []).some((k) => k.trim().toLowerCase() === "local-only")
        ? [...(context.dataKinds ?? []), "local-only"]
        : context.dataKinds;
    if (!preferred) {
      const localFallback = this.pickLocalFallbackAdapter();
      if (!localFallback || context.strictPinned) {
        throw new Error(`Provider "${binding.provider}" is not registered for task "${taskId}".`);
      }
      const decision = this.dataRoutingPolicy.evaluate({
        paths: context.paths,
        apps: context.apps,
        urls: context.urls,
        titles: context.titles,
        provenance: context.provenance,
        dataKinds: effectiveDataKinds,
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

    const rawDecision = this.dataRoutingPolicy.evaluate({
      paths: context.paths,
      apps: context.apps,
      urls: context.urls,
      titles: context.titles,
      provenance: context.provenance,
      dataKinds: effectiveDataKinds,
      targetProvider: preferred.id,
      targetLocality: preferred.locality,
    });

    const contextBuckets: PrivacySignalBuckets = {
      paths: new Set((context.paths ?? []).map((p) => p.trim()).filter(Boolean)),
      urls: new Set((context.urls ?? []).map((u) => u.trim()).filter(Boolean)),
      apps: new Set((context.apps ?? []).map((a) => a.trim()).filter(Boolean)),
      titles: new Set((context.titles ?? []).map((t) => t.trim()).filter(Boolean)),
      dataKinds: new Set((effectiveDataKinds ?? []).map((k) => k.trim()).filter(Boolean)),
    };
    const exclViolation =
      rawDecision.allowed && !isLocalOnlyLocality(preferred.locality)
        ? findExclusionPolicyViolation(contextBuckets, this.exclusionPolicy)
        : null;
    const decision: DataRoutingDecision = exclViolation
      ? {
          allowed: false,
          mode: "local-only",
          reason: exclViolation.reason,
          matchedRuleId: "exclusion-policy",
        }
      : rawDecision;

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
        // Held back by offline mode alone: refused the same way as by the data it carries.
        throw new DataRoutingPolicyViolationError(
          {
            allowed: false,
            mode: "local-only",
            reason: "Offline reduced mode is on and no local model is ready on this machine.",
            matchedRuleId: "offline-mode",
          },
          preferred.locality,
          preferred.id,
        );
      }

      const fallbackDecision = this.dataRoutingPolicy.evaluate({
        paths: context.paths,
        apps: context.apps,
        urls: context.urls,
        titles: context.titles,
        provenance: context.provenance,
        dataKinds: effectiveDataKinds,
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
          locality: preferred.locality,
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
    rawRequest: ProviderCompletionRequest &
      TaskRoutingContext & {
        providerOverride?: ProviderKind;
        allowFallback?: boolean;
        /** What the call is for, in the cost log ("summary" for the quarantined reader). */
        callPurpose?: ModelCallPurpose;
        /** The kinds of data it carries, as the cost log names them; else its `dataKinds`. */
        auditDataKinds?: readonly string[];
      },
  ): Promise<ProviderResponse> {
    // What the session and the turn the call is made in carry (the local-only lock, the
    // turn's own data) routes it as well: it may not go where the turn itself may not.
    const request = {
      ...rawRequest,
      ...mergeRoutingContext(
        rawRequest,
        this.modelCallGate?.routingContext({
          taskId: rawRequest.taskId,
          ...(rawRequest.signal ? { signal: rawRequest.signal } : {}),
        }),
      ),
    };
    const buckets: PrivacySignalBuckets = {
      paths: new Set((request.paths ?? []).map((p) => p.trim()).filter(Boolean)),
      urls: new Set((request.urls ?? []).map((u) => u.trim()).filter(Boolean)),
      apps: new Set((request.apps ?? []).map((a) => a.trim()).filter(Boolean)),
      titles: new Set((request.titles ?? []).map((t) => t.trim()).filter(Boolean)),
      dataKinds: new Set((request.dataKinds ?? []).map((k) => k.trim()).filter(Boolean)),
    };
    if (request.dataClassification === "local-only") {
      buckets.dataKinds.add("local-only");
    }
    collectOffMachinePrivacySignals(
      [request.systemPrompt, request.messages],
      buckets,
      this.exclusionPolicy,
    );
    const screenContext: TaskRoutingContext = {
      paths: [...buckets.paths],
      apps: [...buckets.apps],
      urls: [...buckets.urls],
      titles: [...buckets.titles],
      provenance: request.provenance,
      dataKinds: [...buckets.dataKinds],
      dataClassification: request.dataClassification,
      strictPinned: request.allowFallback === false,
    };

    if (request.providerOverride) {
      const target = this.providers.get(request.providerOverride);
      if (!target) {
        throw new Error(`Provider "${request.providerOverride}" is not registered.`);
      }
      const decision = await this.dataRoutingPolicy.evaluateAsync({
        paths: screenContext.paths,
        apps: screenContext.apps,
        urls: screenContext.urls,
        titles: screenContext.titles,
        provenance: screenContext.provenance,
        dataKinds: screenContext.dataKinds,
        targetProvider: target.id,
        targetLocality: target.locality,
      });
      if (!decision.allowed) {
        throw new DataRoutingPolicyViolationError(decision, target.locality, target.id);
      }
      if (!isLocalOnlyLocality(target.locality)) {
        const exclViolation = findExclusionPolicyViolation(buckets, this.exclusionPolicy);
        if (exclViolation) {
          throw new DataRoutingPolicyViolationError(
            {
              allowed: false,
              mode: "local-only",
              reason: exclViolation.reason,
              matchedRuleId: "exclusion-policy",
            },
            target.locality,
            target.id,
          );
        }
        if (request.dataClassification === "local-only") {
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
      }
      if (
        this.offlineCoordinator &&
        !this.offlineCoordinator.isProviderLocalityAvailable(target.locality)
      ) {
        throw new Error(
          `Offline reduced mode blocks dispatch to "${target.id}" (${target.locality}).`,
        );
      }
      // Off this machine a call goes only where its task is bound: an override may name
      // that provider again (or keep the work here), never another one.
      const bound = this.getBinding(request.taskId?.trim() || "default");
      if (!isLocalOnlyLocality(target.locality) && bound.provider !== target.id) {
        throw new OffMachineRefusedError(
          `Task "${bound.taskId}" is bound to ${bound.provider}, so nothing of it is sent to ${target.id}.`,
        );
      }
      const outbound = !isLocalOnlyLocality(target.locality)
        ? this.scrubRequestForOffMachine(request, target)
        : request;
      // The model named in the cost log is the one the request asks for: off this machine,
      // the bound one unless the request names another of that provider's.
      const overrideModel =
        request.modelId ?? (bound.provider === target.id ? bound.modelId : undefined);
      return this.completeThroughGate(target, overrideModel ?? "default", request, () =>
        target.complete(overrideModel ? { ...outbound, modelId: overrideModel } : outbound),
      );
    }

    const route = this.resolveForTask(request.taskId, screenContext);
    // Fail-closed async symlink verification before dispatch.
    await this.dataRoutingPolicy.assertAllowedAsync({
      paths: screenContext.paths,
      apps: screenContext.apps,
      urls: screenContext.urls,
      titles: screenContext.titles,
      provenance: screenContext.provenance,
      dataKinds: screenContext.dataKinds,
      targetProvider: route.adapter.id,
      targetLocality: route.adapter.locality,
    });
    if (!isLocalOnlyLocality(route.adapter.locality)) {
      if (request.dataClassification === "local-only") {
        throw new DataRoutingPolicyViolationError(
          {
            allowed: false,
            mode: "local-only",
            reason: "Explicit local-only classification cannot leave device.",
          },
          route.adapter.locality,
          route.adapter.id,
        );
      }
      const exclViolation = findExclusionPolicyViolation(buckets, this.exclusionPolicy);
      if (exclViolation) {
        throw new DataRoutingPolicyViolationError(
          {
            allowed: false,
            mode: "local-only",
            reason: exclViolation.reason,
            matchedRuleId: "exclusion-policy",
          },
          route.adapter.locality,
          route.adapter.id,
        );
      }
    }
    const outbound = !isLocalOnlyLocality(route.adapter.locality)
      ? this.scrubRequestForOffMachine(request, route.adapter)
      : request;
    const modelId = request.modelId ?? route.binding.modelId;
    return this.completeThroughGate(route.adapter, modelId, request, () =>
      route.adapter.complete({
        ...outbound,
        modelId,
        dataClassification:
          route.decision.mode === "local-only" ? "local-only" : request.dataClassification,
      }),
    );
  }

  /**
   * Makes one `complete` call through the consent gate: off this machine only with consent
   * and recorded before it leaves; any call it makes recorded with its outcome. Without a
   * gate nothing goes off this machine, and a call here is made as it is, unrecorded.
   */
  private async completeThroughGate(
    adapter: ProviderAdapter,
    modelId: string,
    request: ProviderCompletionRequest &
      TaskRoutingContext & {
        callPurpose?: ModelCallPurpose;
        auditDataKinds?: readonly string[];
      },
    send: () => Promise<ProviderResponse>,
  ): Promise<ProviderResponse> {
    const gate = this.modelCallGate;
    const target = adapterCallTarget(adapter, modelId);
    if (!gate) {
      if (!isLocalOnlyLocality(adapter.locality)) throw noGateRefusal(target);
      return send();
    }
    const permit = await gate.open({
      taskId: request.taskId?.trim() || "default",
      purpose: request.callPurpose ?? "summary",
      target,
      dataKinds: request.auditDataKinds ?? ["prompt", ...(request.dataKinds ?? [])],
      ...(request.signal ? { signal: request.signal } : {}),
    });
    try {
      const response = await send();
      const { usage } = response;
      permit.settle({
        ok: true,
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
        costUsd: usage?.estimatedCostUsd,
        estimated: usage?.inputTokens === undefined,
      });
      return response;
    } catch (error) {
      permit.settle({ ok: false, error, stopped: request.signal?.aborted === true });
      throw error;
    }
  }

  createSessionForTask(options: {
    taskId: string;
    systemPrompt: string;
    context?: TaskRoutingContext;
    /**
     * Asked at each escalation: whether the conversation has read something that stays on
     * this computer. Live, because the session outlives the turn that read it.
     */
    isSessionLocalOnly?: () => boolean;
    /** Routes this session by this binding instead of the task's own (a one-off model). */
    binding?: ModelBinding;
  }): { session: ChatSessionLike; route: ResolvedTaskRoute } {
    const route = options.binding
      ? this.resolveForBinding({ ...options.binding, taskId: options.taskId }, options.context)
      : this.resolveForTask(options.taskId, options.context);
    // A session off this machine asks the gate at each model step, unless its caller brings
    // its own step check (the brain's turn, which asks the same consent per model).
    const gated = (session: ChatSessionLike, adapter: ProviderAdapter, modelId: string) =>
      isLocalOnlyLocality(adapter.locality)
        ? session
        : gateSessionSteps(
            session,
            () => this.modelCallGate,
            {
              taskId: options.taskId,
              purpose: "session",
              target: adapterCallTarget(adapter, modelId),
              dataKinds: ["prompt", ...(options.context?.dataKinds ?? [])],
            },
            { trustCallerHook: true },
          );
    const primary = gated(
      route.adapter.createSession({
        taskId: options.taskId,
        modelId: route.binding.modelId,
        systemPrompt: options.systemPrompt,
        dataClassification: route.dataClassification,
      }),
      route.adapter,
      route.binding.modelId,
    );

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
        const leavesMachine = !isLocalOnlyLocality(targetAdapter.locality);
        // What a local-only tool returned (a memory, a connector record, a notification)
        // may be quoted anywhere in a later local reply, so a session that read any is not
        // escalated off-machine at all: redacting the tool result alone would not keep it here.
        if (
          leavesMachine &&
          (escalationInput.sessionReadLocalOnly ||
            escalationInput.toolResults.some((entry) => LOCAL_ONLY_RESULT_TOOLS.has(entry.tool)))
        ) {
          return null;
        }
        const buckets: PrivacySignalBuckets = {
          paths: new Set<string>(options.context?.paths ?? []),
          urls: new Set<string>(options.context?.urls ?? []),
          apps: new Set<string>(options.context?.apps ?? []),
          titles: new Set<string>(options.context?.titles ?? []),
          dataKinds: new Set<string>(options.context?.dataKinds ?? []),
          // Guesses read out of text: compared by name, never looked up.
          mentionedPaths: new Set<string>(),
        };
        if (
          options.context?.dataClassification === "local-only" ||
          route.dataClassification === "local-only"
        ) {
          buckets.dataKinds.add("local-only");
        }
        const sources = [
          escalationInput.text,
          escalationInput.primaryReply,
          ...escalationInput.toolResults.map((t) => `${t.tool} ${t.result}`),
          leavesMachine ? stripMemoriesForCloud(options.systemPrompt) : options.systemPrompt,
        ];
        collectOffMachinePrivacySignals(sources, buckets, this.exclusionPolicy);
        const decision = await this.dataRoutingPolicy.evaluateAsync({
          paths: [...buckets.paths],
          mentionedPaths: [...(buckets.mentionedPaths ?? [])],
          urls: [...buckets.urls],
          apps: [...buckets.apps],
          titles: [...buckets.titles],
          provenance: options.context?.provenance,
          dataKinds: [...buckets.dataKinds],
          targetProvider: targetAdapter.id,
          targetLocality: targetAdapter.locality,
        });
        if (!decision.allowed) return null;
        if (leavesMachine && findExclusionPolicyViolation(buckets, this.exclusionPolicy) !== null) {
          return null;
        }
        if (
          this.offlineCoordinator &&
          !this.offlineCoordinator.isProviderLocalityAvailable(targetAdapter.locality)
        ) {
          return null;
        }
        return {
          targetLabel: `${targetAdapter.id}:${escTarget.modelId}`,
          leavesMachine,
          session: gated(
            targetAdapter.createSession({
              taskId: options.taskId,
              modelId: escTarget.modelId,
              systemPrompt: leavesMachine
                ? scrubTextForCloud(
                    stripMemoriesForCloud(options.systemPrompt),
                    new Map(),
                    this.home,
                    this.userName,
                  )
                : options.systemPrompt,
              dataClassification: decision.mode === "local-only" ? "local-only" : "workspace",
            }),
            targetAdapter,
            escTarget.modelId,
          ),
        };
      },
      this.userAddress,
      this.home,
      this.userName,
      options.isSessionLocalOnly,
    );

    return { session: wrapped, route };
  }
}
