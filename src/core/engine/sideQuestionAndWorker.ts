import type { LlamaContext } from "node-llama-cpp";
import { withToolAwareContextFit } from "../contextFit.ts";
import { DataRoutingPolicy, DataRoutingPolicyViolationError } from "../dataRoutingPolicy.ts";
import {
  collectOffMachinePrivacySignals,
  ExclusionPolicy,
  findExclusionPolicyViolation,
} from "../exclusionPolicy.ts";
import { scrubTextForCloud } from "../hybridPipeline.ts";
import {
  gateSessionSteps,
  noGateRefusal,
  serverCallTarget,
  type ModelCallGate,
  type ModelCallPermit,
  type ModelCallPurpose,
} from "../modelCallGate.ts";
import type { ModelRouter, TaskRoutingContext } from "../modelRouter.ts";
import type { OfflineCoordinator } from "../offlineCoordinator.ts";
import {
  classifyInferenceEndpoint,
  openAiSideQuestionOutcome,
  OpenAiCompatibleSession,
  type BeforeModelStepHook,
  type BeforeModelStepResult,
  type ChatSessionLike,
  type InferenceBackendConfig,
  type InferenceScope,
} from "../openaiBackend.ts";
import {
  buildLocalSideContextOptions,
  isFile,
  isVulkanFlashAttentionKvError,
  tuned,
} from "./helpers.ts";
import type { EngineOptions, EngineWorker, Loaded, RoutedSessionState, SideWorkEntry } from "./shared.ts";

export interface SideWorkHost {
  getOptions(): EngineOptions;
  getModelRouter(): ModelRouter | undefined;
  getExclusionPolicy(): ExclusionPolicy | undefined;
  getDataRoutingPolicy(): DataRoutingPolicy | undefined;
  getOfflineCoordinator(): OfflineCoordinator | undefined;
  getModelCallGate(): ModelCallGate | undefined;
  getActiveTaskId(): string;
  getActiveTaskContext(): TaskRoutingContext;
  getLoaded(): Loaded | null;
  getRoutedSession?: () => RoutedSessionState | null;
  isRoutedStale?: () => boolean;
  isDisposed(): boolean;
  isUnloading(): boolean;
  isResting(): boolean;
  isAnswering(): boolean;
  setAnswering(answering: boolean): void;
  hasIdleTimer(): boolean;
  getSideWorks(): Set<SideWorkEntry>;
  activeRemoteConfig(): InferenceBackendConfig | null;
  cancelIdleUnload(): void;
  armTimers(): void;
  restingNow(): void;
  assertOffMachinePayloadAllowed(
    scope: "private-lan" | "remote-internet",
    extraValues: readonly unknown[],
    extraDataKinds?: readonly string[],
  ): Promise<void>;
}

export async function assertOffMachinePayloadAllowed(
  host: SideWorkHost,
  scope: "private-lan" | "remote-internet",
  extraValues: readonly unknown[],
  extraDataKinds: readonly string[] = [],
): Promise<void> {
  const offlineCoordinator = host.getOfflineCoordinator();
  if (offlineCoordinator && !offlineCoordinator.isProviderLocalityAvailable(scope)) {
    throw new DataRoutingPolicyViolationError(
      {
        allowed: false,
        mode: "local-only",
        reason:
          offlineCoordinator.getState().reason ??
          `Offline reduced mode blocks off-machine provider "openai" (${scope}).`,
        matchedRuleId: "offline-mode",
      },
      scope,
      "openai",
    );
  }
  const options = host.getOptions();
  const modelRouter = host.getModelRouter();
  const activeTaskContext = host.getActiveTaskContext();
  const activeExclusion =
    host.getExclusionPolicy() ??
    modelRouter?.getExclusionPolicy() ??
    new ExclusionPolicy({
      home: options.home,
      workspace: options.home,
    });
  const buckets = {
    paths: new Set<string>(activeTaskContext.paths ?? []),
    urls: new Set<string>(activeTaskContext.urls ?? []),
    apps: new Set<string>(activeTaskContext.apps ?? []),
    titles: new Set<string>(activeTaskContext.titles ?? []),
    dataKinds: new Set<string>([
      ...(activeTaskContext.dataKinds ?? []),
      ...extraDataKinds,
    ]),
  };
  collectOffMachinePrivacySignals(extraValues, buckets, activeExclusion);
  const violation = findExclusionPolicyViolation(buckets, activeExclusion);
  if (violation) {
    throw new DataRoutingPolicyViolationError(
      {
        allowed: false,
        mode: "local-only",
        reason: violation.reason,
        matchedRuleId: "exclusion-policy",
      },
      scope,
      "openai",
    );
  }
  const policy =
    host.getDataRoutingPolicy() ??
    modelRouter?.getDataRoutingPolicy() ??
    new DataRoutingPolicy({
      home: options.home,
      workspace: options.home,
    });
  await policy.assertAllowedAsync({
    paths: [...buckets.paths],
    urls: [...buckets.urls],
    apps: [...buckets.apps],
    titles: [...buckets.titles],
    provenance: activeTaskContext.provenance,
    dataKinds: [...buckets.dataKinds],
    targetProvider: "openai",
    targetLocality: scope,
  });
}

/**
 * The inference server a side question goes to, or null for her own model. It answers only
 * for a task that runs on it, as in `session()`: a task bound by name (to her own model, or to
 * a provider) is not its work.
 */
export function sideQuestionServer(
  host: Pick<SideWorkHost, "getModelRouter" | "getActiveTaskId" | "activeRemoteConfig">,
): InferenceBackendConfig | null {
  return host.getModelRouter()?.getExplicitBinding(host.getActiveTaskId())
    ? null
    : host.activeRemoteConfig();
}

/**
 * Where a side question asked now would go (see `sideQuestion`): her own model, on this PC, or
 * the inference server's place. Null when that server's address does not read as one.
 */
export function sideQuestionRoute(
  host: Pick<SideWorkHost, "getModelRouter" | "getActiveTaskId" | "activeRemoteConfig">,
): { scope: InferenceScope; leavesMachine: boolean } | null {
  const remote = sideQuestionServer(host);
  if (remote === null) return { scope: "local-gguf", leavesMachine: false };
  const checked = classifyInferenceEndpoint(remote.baseUrl);
  return checked.ok ? { scope: checked.scope, leavesMachine: checked.leavesMachine } : null;
}

/**
 * Lets one call to the inference server through the consent gate: off this machine only
 * with consent and recorded before it leaves (refused with no gate); on this computer
 * recorded once it ends, when there is a gate to record it.
 */
export async function openServerCall(
  host: Pick<SideWorkHost, "getModelCallGate">,
  remote: InferenceBackendConfig,
  taskId: string,
  purpose: ModelCallPurpose,
  dataKinds: readonly string[],
): Promise<ModelCallPermit | null> {
  const target = serverCallTarget(remote);
  const gate = host.getModelCallGate();
  if (!gate) {
    if (target.view.leavesMachine) throw noGateRefusal(target);
    return null;
  }
  return gate.open({ taskId, purpose, target, dataKinds });
}

/** `sideQuestion` asked of her own model only, never of an inference server; null if none. */
export async function localModelSideQuestion(
  host: SideWorkHost,
  instructions: string,
  text: string,
  signal?: AbortSignal,
  maxTokens = 900,
): Promise<string | null> {
  const loaded = host.getLoaded();
  // Not while the model is being put away: work begun now would lose it half-way.
  if (!loaded || host.isDisposed() || host.isAnswering() || host.isUnloading()) return null;
  const stop = new AbortController();
  const stopSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const work = (async (): Promise<string | null> => {
    // Its own small working space, so the conversation's is left exactly as it was.
    // Apply Flash Attention + Q8_0 KV quantization whenever safe so temporary side contexts
    // never spike VRAM with unquantized FP16 KV caches (falling back to FA off on Vulkan drop).
    const sideCtxOptions = buildLocalSideContextOptions({
      contextSize: { min: 2048, max: 6144 },
      adapter: loaded.adapter,
      flashAttentionSupported: loaded.model.flashAttentionSupported,
      computeBackend: loaded.computeBackend,
      vulkanFlashAttentionSupported: loaded.vulkanFaBlocked ? false : undefined,
    });
    let context: LlamaContext;
    try {
      context = await loaded.model.createContext(sideCtxOptions);
    } catch (err) {
      if (!isVulkanFlashAttentionKvError(err)) throw err;
      loaded.vulkanFaBlocked = true;
      context = await loaded.model.createContext({
        contextSize: { min: 2048, max: 6144 },
        ...tuned(loaded.adapter),
        flashAttention: false,
      });
    }
    try {
      if (stopSignal.aborted) return null;
      // This is plain writing-up, and it runs while the user may be waiting to talk
      // again: a model that would think first is asked to answer straight away.
      // Between a refresh and the next message there is no session to copy the form from.
      const usual = loaded.stale ? null : loaded.session.chatWrapper;
      const { LlamaChatSession, QwenChatWrapper } = loaded.llamaMod;
      const session = new LlamaChatSession({
        contextSequence: context.getSequence(),
        systemPrompt: instructions,
        ...(usual instanceof QwenChatWrapper
          ? {
              chatWrapper: new QwenChatWrapper({
                variation: usual.variation,
                thoughts: "discourage",
              }),
            }
          : {}),
      });
      const answer = await session.prompt(text, {
        maxTokens,
        temperature: 0.2,
        signal: stopSignal,
        stopOnAbortSignal: true,
        budgets: { thoughtTokens: 0 },
      });
      return stopSignal.aborted ? null : answer;
    } finally {
      await context.dispose();
    }
  })();
  const entry: SideWorkEntry = { done: work.catch(() => undefined), stop };
  const sideWorks = host.getSideWorks();
  sideWorks.add(entry);
  host.setAnswering(true);
  try {
    return await work;
  } catch (error) {
    if (!stopSignal.aborted) console.warn("[engine] side work failed:", error);
    return null;
  } finally {
    host.setAnswering(false);
    sideWorks.delete(entry);
    // The countdowns to putting the model away were held off for this.
    if (host.isResting() && host.getLoaded() && !host.hasIdleTimer()) host.armTimers();
  }
}

/**
 * Asks the model one question outside the conversation and returns its answer. Used
 * for her after-conversation note-taking. The conversation never sees it.
 *
 * Never loads or downloads the model: returns null when it is not already in memory,
 * or when the work is stopped or fails.
 */
export async function askSideQuestion(
  host: SideWorkHost,
  instructions: string,
  text: string,
  signal?: AbortSignal,
  sideOptions: { recordedByCaller?: boolean; onThisPcOnly?: boolean } = {},
): Promise<string | null> {
  const remote = sideQuestionServer(host);
  if (remote) {
    if (host.isDisposed() || host.isAnswering()) return null;
    const checked = classifyInferenceEndpoint(remote.baseUrl);
    if (!checked.ok) return null;
    if (sideOptions.onThisPcOnly === true && checked.leavesMachine) return null;
    if (checked.leavesMachine && checked.scope !== "local-loopback") {
      await host.assertOffMachinePayloadAllowed(
        checked.scope,
        [instructions, text],
        ["memory", "history"],
      );
    }
    const options = host.getOptions();
    const outInstructions = checked.leavesMachine
      ? scrubTextForCloud(instructions, new Map(), options.home, options.userName)
      : instructions;
    const outText = checked.leavesMachine
      ? scrubTextForCloud(text, new Map(), options.home, options.userName)
      : text;
    host.setAnswering(true);
    try {
      // Off this machine only with consent, written to the cost log before it leaves; here
      // or not, logged with its outcome like a chat turn.
      const permit =
        sideOptions.recordedByCaller === true && !checked.leavesMachine
          ? null
          : await openServerCall(host, remote, "side-question", "side-question", [
              "prompt",
              "memory",
              "history",
            ]);
      const answer = await openAiSideQuestionOutcome(
        remote,
        outInstructions,
        outText,
        signal,
        options.fetchImpl,
      );
      if (answer.failure !== null) {
        permit?.settle({ ok: false, error: answer.failure, stopped: signal?.aborted === true });
        return null;
      }
      permit?.settle({
        ok: true,
        inputTokens: Math.ceil((outInstructions.length + outText.length) / 4),
        outputTokens: Math.ceil((answer.text ?? "").length / 4),
      });
      return answer.text;
    } finally {
      host.setAnswering(false);
    }
  }
  const routed = host.getRoutedSession?.();
  if (
    routed &&
    !host.isRoutedStale?.() &&
    !host.getLoaded() &&
    !host.isDisposed() &&
    !host.isAnswering() &&
    !host.isUnloading()
  ) {
    const localAdapter = host.getModelRouter()?.getProvider("local-llama");
    const runningCheck = (localAdapter as { isRunning?: () => boolean } | undefined)?.isRunning;
    if (
      localAdapter &&
      localAdapter.locality === "local-loopback" &&
      (typeof runningCheck !== "function" || runningCheck.call(localAdapter))
    ) {
      const stop = new AbortController();
      const stopSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
      const work = localAdapter
        .complete({
          taskId: "side-question",
          modelId: "auto",
          systemPrompt: instructions,
          messages: [{ role: "user", content: text }],
          maxTokens: 900,
          temperature: 0.2,
          dataClassification: "local-only",
          signal: stopSignal,
        })
        .then((res) => (stopSignal.aborted ? null : res.text || null));
      const entry: SideWorkEntry = { done: work.catch(() => undefined), stop };
      const sideWorks = host.getSideWorks();
      sideWorks.add(entry);
      host.setAnswering(true);
      try {
        return await work;
      } catch (error) {
        if (!stopSignal.aborted) console.warn("[engine] side work failed:", error);
        return null;
      } finally {
        host.setAnswering(false);
        sideWorks.delete(entry);
        if (host.isResting() && host.getLoaded() && !host.hasIdleTimer()) host.armTimers();
      }
    }
  }
  return localModelSideQuestion(host, instructions, text, signal);
}

/**
 * Opens a second, separate conversation with the model for a job she does on her own
 * (research, say) while the main conversation carries on. It has its own working
 * space and its own instructions, and shares nothing with the main conversation.
 */
export async function openEngineWorker(
  host: SideWorkHost,
  instructions: string,
  workerOptions?: {
    adapterPath?: string | null;
    contextMax?: number;
    /** What the worker's calls are filed under in the cost log ("research", ...). */
    taskId?: string;
  },
): Promise<EngineWorker | null> {
  if (host.isDisposed() || host.isUnloading()) return null;
  const options = host.getOptions();
  const sideWorks = host.getSideWorks();
  // The chosen inference server takes a worker only for work that runs on it, as in
  // `sideQuestion` and `session()`: with the task bound by name (to her own model, or to a
  // provider), the worker is her own model's.
  const remote = host.getModelRouter()?.getExplicitBinding(host.getActiveTaskId())
    ? null
    : host.activeRemoteConfig();
  if (remote) {
    const checked = classifyInferenceEndpoint(remote.baseUrl);
    const leavesScope =
      checked.ok && checked.leavesMachine && checked.scope !== "local-loopback"
        ? checked.scope
        : null;
    if (leavesScope) {
      await host.assertOffMachinePayloadAllowed(leavesScope, [instructions]);
    }
    const scrub = (raw: string): string =>
      scrubTextForCloud(raw, new Map(), options.home, options.userName);
    const outInstructions = leavesScope ? scrub(instructions) : instructions;
    const stop = new AbortController();
    let finish: () => void = () => undefined;
    const entry: SideWorkEntry = {
      done: new Promise<void>((resolve) => (finish = resolve)),
      stop,
    };
    sideWorks.add(entry);
    const rawSession = new OpenAiCompatibleSession(remote, outInstructions, options.fetchImpl);
    const checkedSession: EngineWorker["session"] = leavesScope
      ? (() => {
          const mergeBeforeModelStep = (
            callerHook?: BeforeModelStepHook,
          ): BeforeModelStepHook => {
            return async (ctx) => {
              await host.assertOffMachinePayloadAllowed(leavesScope, [
                ctx.systemPrompt,
                ctx.messages,
              ]);
              const baseRes: BeforeModelStepResult = {
                systemPrompt: scrub(ctx.systemPrompt),
                scrubText: scrub,
              };
              if (!callerHook) return baseRes;
              const callerRes = await callerHook(ctx);
              if (!callerRes) return baseRes;
              const callerScrub = callerRes.scrubText;
              return {
                systemPrompt: scrub(callerRes.systemPrompt ?? ctx.systemPrompt),
                scrubText: callerScrub ? (s: string) => callerScrub(scrub(s)) : scrub,
              };
            };
          };
          const wrapped: ChatSessionLike & {
            meter(): { input: number; output: number; held: number; size: number; kept: number };
          } = {
            getChatHistory: () => rawSession.getChatHistory(),
            setChatHistory: (items) => rawSession.setChatHistory(items),
            meter: () => rawSession.meter(),
            dispose: () => rawSession.dispose(),
            prompt: async (text, promptOptions = {}) => {
              await host.assertOffMachinePayloadAllowed(leavesScope, [text]);
              const safeText = scrub(text);
              return await rawSession.prompt(safeText, {
                ...promptOptions,
                beforeModelStep: mergeBeforeModelStep(promptOptions.beforeModelStep),
              });
            },
            decide: async (checkSpec, extra) =>
              await rawSession.decide(checkSpec, {
                ...extra,
                beforeModelStep: mergeBeforeModelStep(extra?.beforeModelStep),
              }),
          };
          return wrapped;
        })()
      : rawSession;
    // Each request it makes passes the consent gate after the checks above: off this
    // machine only with consent and logged before it leaves; logged with its outcome like
    // a chat turn wherever the server is.
    const session: EngineWorker["session"] = {
      ...gateSessionSteps(
        checkedSession,
        () => host.getModelCallGate(),
        {
          taskId: workerOptions?.taskId?.trim() || "worker",
          purpose: "worker",
          target: serverCallTarget(remote),
          dataKinds: ["prompt", "web"],
        },
        {
          usage: () => {
            const used = rawSession.meter();
            return { input: used.input, output: used.output };
          },
        },
      ),
      meter: () => rawSession.meter(),
    };
    let closed = false;
    return {
      session,
      signal: stop.signal,
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          session.dispose();
        } finally {
          sideWorks.delete(entry);
          finish();
          if (host.isResting()) host.restingNow();
        }
      },
    };
  }
  const loaded = host.getLoaded();
  return loaded ? openLocalWorker(host, loaded, instructions, workerOptions) : null;
}

/** A worker of her own model's, which `loaded` is: see `openEngineWorker`. */
export async function openLocalWorker(
  host: SideWorkHost,
  loaded: Loaded,
  instructions: string,
  workerOptions?: { adapterPath?: string | null; contextMax?: number },
): Promise<EngineWorker> {
  const sideWorks = host.getSideWorks();
  const stop = new AbortController();
  let finish: () => void = () => undefined;
  const entry: SideWorkEntry = {
    done: new Promise<void>((resolve) => (finish = resolve)),
    stop,
  };
  sideWorks.add(entry);
  host.cancelIdleUnload();
  try {
    let adapter =
      workerOptions?.adapterPath !== undefined ? workerOptions.adapterPath : loaded.adapter;
    if (adapter !== null && !(await isFile(adapter))) adapter = null;
    const maxCtx = Math.max(4096, Math.round(workerOptions?.contextMax ?? 12288));
    const workerCtxOptions = buildLocalSideContextOptions({
      contextSize: { min: Math.min(6144, maxCtx), max: maxCtx },
      adapter,
      flashAttentionSupported: loaded.model.flashAttentionSupported,
      computeBackend: loaded.computeBackend,
      vulkanFlashAttentionSupported: loaded.vulkanFaBlocked ? false : undefined,
    });
    let context: LlamaContext;
    try {
      context = await loaded.model.createContext(workerCtxOptions);
    } catch (err) {
      if (!isVulkanFlashAttentionKvError(err)) throw err;
      loaded.vulkanFaBlocked = true;
      context = await loaded.model.createContext({
        contextSize: { min: Math.min(6144, maxCtx), max: maxCtx },
        ...tuned(adapter),
        flashAttention: false,
      });
    }
    const { LlamaChatSession } = loaded.llamaMod;
    const session = withToolAwareContextFit(
      (contextShift) =>
        new LlamaChatSession({
          contextSequence: context.getSequence(),
          systemPrompt: instructions,
          contextShift,
        }),
    );
    let closed = false;
    return {
      session,
      signal: stop.signal,
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          session.dispose();
          await context.dispose();
        } finally {
          sideWorks.delete(entry);
          finish();
          // The model stayed loaded for this; start counting down again if nobody is talking.
          if (host.isResting()) host.restingNow();
        }
      },
    };
  } catch (error) {
    sideWorks.delete(entry);
    finish();
    if (host.isResting()) host.restingNow();
    throw error;
  }
}

/** A worker as a plain session: it stops when its model is let go, and disposing closes it. */
export function sessionOfWorker(worker: EngineWorker): ChatSessionLike {
  const session = worker.session as unknown as ChatSessionLike;
  const stoppedBy = (signal: AbortSignal | undefined): AbortSignal =>
    signal ? AbortSignal.any([signal, worker.signal]) : worker.signal;
  return {
    getChatHistory: () => session.getChatHistory(),
    setChatHistory: (items) => session.setChatHistory(items),
    prompt: (text, options) =>
      session.prompt(text, { ...options, signal: stoppedBy(options?.signal) }),
    decide: (options, extra) =>
      session.decide(options, { ...extra, signal: stoppedBy(extra?.signal) }),
    dispose: () => {
      worker.close().catch((error: unknown) => {
        console.warn("[engine] a session beside her conversation could not be closed:", error);
      });
    },
  };
}
