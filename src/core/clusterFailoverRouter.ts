import {
  estimateWireTokens,
  fitWireMessagesToContext,
  isContextOverflowText,
  isWireContextOverflowError,
  parseReportedContextLimit,
} from "./contextFit.ts";
import {
  type DataRoutingPolicy,
} from "./dataRoutingPolicy.ts";
import {
  collectOffMachinePrivacySignals,
  type ExclusionPolicy,
  findExclusionPolicyViolation,
  type PrivacySignalBuckets,
} from "./exclusionPolicy.ts";
import type { ProvenanceClass } from "./memory.ts";
import type { OfflineCoordinator } from "./offlineCoordinator.ts";
import type { ChatSessionModelFunctions } from "node-llama-cpp";
import {
  canonicalJson,
  type ClusterFailoverController,
  type ClusterToolCallRequest,
  type ConfiguredClusterPeer,
  type FailoverTurnResult,
  type LocalResumeContext,
} from "./clusterFailover.ts";
import {
  streamOpenAiChatViaPinnedPqcTls,
  type OpenAiPinnedPqcChatMessage,
} from "./clusterOpenAiStream.ts";
import { HomeClusterFabricError, type HomeClusterMtlsCredentials } from "./homeClusterFabric.ts";
import { ClusterAdapterError } from "./primaClusterAdapter.ts";
import type { Tb5RdmaBridge } from "./tb5RdmaBridge.ts";
import { ONLY_LOOKS, TOOLS_DEF } from "./permissions/toolsAndSets.ts";
import {
  normalizeMessagesToSimple,
  type DataClassification,
  type ProviderAdapter,
  type ProviderKind,
  type SimpleProviderMessage,
} from "./providers/types.ts";

const READ_ONLY_ACTIONS = new Set(["list", "status", "get", "read", "show"]);

function hasNonEmptyStringField(args: Record<string, unknown>, key: string): boolean {
  const val = args[key];
  return typeof val === "string" && val.trim().length > 0;
}

/**
 * Returns true when a tool call is strictly read-only / observational (never mutates external
 * or filesystem state), so repeating it after a Home Cluster failover drop is always safe.
 */
export function isReadOnlyClusterToolCall(
  toolName: string,
  args: Record<string, unknown>,
): boolean {
  if (ONLY_LOOKS.has(toolName)) return true;
  if (toolName === TOOLS_DEF.deckLog) return false;
  const action = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
  if (toolName === TOOLS_DEF.agenda) {
    return action === "list";
  }
  if (toolName === TOOLS_DEF.missions) {
    if (
      hasNonEmptyStringField(args, "stop") ||
      hasNonEmptyStringField(args, "resume") ||
      hasNonEmptyStringField(args, "pin") ||
      hasNonEmptyStringField(args, "note") ||
      args["unpin"] === true
    ) {
      return false;
    }
    return action === "" || READ_ONLY_ACTIONS.has(action);
  }
  if (toolName === TOOLS_DEF.reminders) {
    if (hasNonEmptyStringField(args, "cancel") || hasNonEmptyStringField(args, "move")) {
      return false;
    }
    return action === "" || READ_ONLY_ACTIONS.has(action);
  }
  if (toolName === TOOLS_DEF.windows) {
    return action === "" || READ_ONLY_ACTIONS.has(action);
  }
  if (toolName === TOOLS_DEF.clipboard) {
    return action === "read" || action === "get";
  }
  return false;
}

/**
 * Computes a stable deduplication key for side-effecting tool calls across Home Cluster failover.
 * For `run_command`, compares strictly by the command text so reworded `why`/`reason` commentary
 * from the fallback model never causes a side-effecting command to execute twice.
 */
export function clusterToolDedupeKey(
  toolName: string,
  args: Record<string, unknown>,
): string {
  if (toolName === TOOLS_DEF.runCommand) {
    const command = typeof args["command"] === "string" ? args["command"].trim() : "";
    if (command) {
      return `${toolName}:${canonicalJson({ command })}`;
    }
  }
  if ("why" in args || "reason" in args) {
    const stripped: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) {
      if (k === "why" || k === "reason") continue;
      stripped[k] = v;
    }
    return `${toolName}:${canonicalJson(stripped)}`;
  }
  return `${toolName}:${canonicalJson(args)}`;
}

/**
 * Production Cluster Turn Failover Orchestrator (`src/core/clusterFailoverRouter.ts`).
 *
 * Bridges `ModelRouter` + `ClusterFailoverController` + `streamOpenAiChatViaPinnedPqcTls`:
 * - Streams real OpenAI-compat `/v1/chat/completions` SSE tokens/tool calls from a configured
 *   pinned `X25519MLKEM768` TLS 1.3 LAN cluster peer while checkpointing in `cluster-failover.enc`.
 * - On mid-generation drop (TCP `RST`, socket close, timeout, thermal throttle) or open circuit,
 *   recovers the exact sealed checkpoint and finishes using Astra's REAL registered local
 *   `ProviderAdapter` (`local-llama` / `ManagedLlamaServerBackend`) — ZERO synthetic fallback tokens.
 */

export const DEFAULT_CLUSTER_CONTEXT_TOKENS = 32_768;

/** True when a Home Cluster peer error indicates the prompt exceeded the peer's context window. */
export function isClusterContextLengthError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const rec = err as { contextLengthExceeded?: unknown; httpStatus?: unknown; responseBody?: unknown; code?: unknown };
    if (rec.contextLengthExceeded === true || rec.code === "CONTEXT_LENGTH_EXCEEDED") return true;
    if (
      (rec.httpStatus === 400 || rec.httpStatus === 413 || rec.httpStatus === 422) &&
      typeof rec.responseBody === "string" &&
      isContextOverflowText(rec.responseBody)
    ) {
      return true;
    }
  }
  return isWireContextOverflowError(err);
}

function computeClusterInputBudget(contextWindow: number | undefined, maxTokens: number | undefined): number {
  const effectiveWindow =
    typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow >= 1_024
      ? Math.floor(contextWindow)
      : DEFAULT_CLUSTER_CONTEXT_TOKENS;
  const reserveOutput = Math.min(
    typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
      ? Math.floor(maxTokens)
      : 1_024,
    Math.floor(effectiveWindow * 0.25),
  );
  return Math.max(1_024, effectiveWindow - reserveOutput);
}

export interface ClusterRoutedTurnRequest {
  readonly taskId?: string;
  readonly conversationId?: string;
  readonly turnId?: string;
  /** Optional explicit configured peer ID; defaults to the first healthy OpenAI-compat peer. */
  readonly peerId?: string;
  /** Optional direct pinned peer override (validated through `connectPinnedPqcMtlsSocket`). */
  readonly peerOverride?: ConfiguredClusterPeer;
  readonly modelId?: string;
  readonly localModelId?: string;
  readonly localModelTier?: "9b" | "27b";
  /** Optional advertised peer context window (tokens) used to trim outgoing messages before dispatch. */
  readonly contextWindow?: number;
  readonly onLearnedContextWindow?: (tokens: number) => void;
  readonly systemPrompt?: string;
  readonly prompt?: string;
  readonly messages?: readonly SimpleProviderMessage[];
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly tools?: readonly Record<string, unknown>[];
  /** Native Astra `ChatSessionModelFunctions` forwarded to local fallback adapters so tool calling stays identical across cluster and local routes. */
  readonly providerTools?: ChatSessionModelFunctions;
  /** Completed tool calls executed in earlier steps of the SAME multi-step turn (never re-run on failover). */
  readonly priorCompletedToolCalls?: readonly {
    readonly toolName: string;
    readonly args: Record<string, unknown>;
    readonly resultText: string;
  }[];
  readonly dataClassification?: DataClassification;
  readonly sessionReadLocalOnly?: boolean;
  readonly credentials?: HomeClusterMtlsCredentials;
  readonly apiKey?: string;
  readonly idleTimeoutMs?: number;
  readonly firstTokenTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onTextChunk?: (delta: string) => void;
  readonly toolGate?: (
    call: ClusterToolCallRequest,
  ) => Promise<{ approved: boolean; policyContextPresent: boolean }> | { approved: boolean; policyContextPresent: boolean };
  readonly executeTool?: (call: ClusterToolCallRequest) => Promise<unknown> | unknown;
}

export interface ClusterRoutedTurnResult extends FailoverTurnResult {
  readonly peerId: string | null;
  readonly negotiatedGroup: string | null;
  readonly serverCertSha256: string | null;
  readonly localFallbackProvider: ProviderKind | null;
  /** Structured tool calls emitted by either the remote cluster peer or local fallback adapter on this step. */
  readonly toolCalls?: readonly { id: string; name: string; params: Record<string, unknown> }[];
  readonly finishReason?: string | null;
  readonly truncatedByLength?: boolean;
}

function isOpenAiCompatBackend(backend: ConfiguredClusterPeer["backend"]): boolean {
  return backend === "llama-server" || backend === "mlx-distributed-byo" || backend === "exo-external-byo";
}

function buildLocalContinuationMessages(
  baseMessages: readonly OpenAiPinnedPqcChatMessage[],
  ctx: LocalResumeContext,
): SimpleProviderMessage[] {
  const out: SimpleProviderMessage[] = [];
  for (const m of baseMessages) {
    if (m.role === "system") continue;
    out.push({
      role: m.role,
      content: m.content ?? "",
      ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
    });
  }
  if (out.length === 0) {
    out.push({ role: "user", content: ctx.prompt });
  }
  if (ctx.partialOutput.length > 0) {
    out.push({ role: "assistant", content: ctx.partialOutput });
  }
  if (
    ctx.partialOutput.length > 0 ||
    ctx.completedToolCalls.length > 0 ||
    ctx.interruptedToolCalls.length > 0
  ) {
    const parts: string[] = [
      ctx.partialOutput.length > 0
        ? "Continue directly from your partial reply above without repeating it."
        : "The remote cluster peer dropped mid-turn before replying. Continue cleanly on this computer.",
    ];
    if (ctx.completedToolCalls.length > 0) {
      const summary = ctx.completedToolCalls
        .map((t) => `${t.toolName}(${JSON.stringify(t.args)})`)
        .join(", ");
      parts.push(
        `Completed verified tool calls ALREADY executed on this host (do NOT call them again): ${summary}.`,
      );
    }
    if (ctx.interruptedToolCalls.length > 0) {
      const summary = ctx.interruptedToolCalls
        .map((t) => `${t.toolName}(${JSON.stringify(t.args)})`)
        .join(", ");
      parts.push(
        `Do NOT re-execute interrupted tool calls (${summary}); they are held for user re-approval.`,
      );
    }
    out.push({ role: "user", content: parts.join(" ") });
  }
  return out;
}

export interface ClusterRoutingPrivacyContext {
  readonly paths?: readonly string[];
  readonly apps?: readonly string[];
  readonly urls?: readonly string[];
  readonly titles?: readonly string[];
  readonly provenance?: readonly ProvenanceClass[];
  readonly dataKinds?: readonly string[];
}

export async function runModelRouterClusterTurn(deps: {
  readonly failoverController: ClusterFailoverController | null;
  readonly tb5RdmaBridge?: Tb5RdmaBridge | null;
  readonly pickLocalFallbackAdapter: () => ProviderAdapter | undefined;
  readonly dataRoutingPolicy: DataRoutingPolicy;
  readonly exclusionPolicy: ExclusionPolicy;
  readonly offlineCoordinator?: OfflineCoordinator;
  readonly request: ClusterRoutedTurnRequest & ClusterRoutingPrivacyContext;
}): Promise<ClusterRoutedTurnResult> {
  const { failoverController, tb5RdmaBridge, pickLocalFallbackAdapter, dataRoutingPolicy, exclusionPolicy, offlineCoordinator, request } = deps;
  const decision = dataRoutingPolicy.evaluate({
    paths: request.paths,
    apps: request.apps,
    urls: request.urls,
    titles: request.titles,
    provenance: request.provenance,
    dataKinds: request.dataKinds,
    targetProvider: "openai",
    targetLocality: "private-lan",
  });
  const buckets: PrivacySignalBuckets = {
    paths: new Set((request.paths ?? []).map((p) => p.trim()).filter(Boolean)),
    urls: new Set((request.urls ?? []).map((u) => u.trim()).filter(Boolean)),
    apps: new Set((request.apps ?? []).map((a) => a.trim()).filter(Boolean)),
    titles: new Set((request.titles ?? []).map((t) => t.trim()).filter(Boolean)),
    dataKinds: new Set((request.dataKinds ?? []).map((k) => k.trim()).filter(Boolean)),
  };
  collectOffMachinePrivacySignals([request.systemPrompt, request.prompt, request.messages], buckets, exclusionPolicy);
  const canUsePrivateLan =
    decision.allowed &&
    findExclusionPolicyViolation(buckets, exclusionPolicy) === null &&
    (offlineCoordinator === undefined || offlineCoordinator.isProviderLocalityAvailable("private-lan"));
  const taskId = request.taskId?.trim() || "default";
  const normalized = normalizeMessagesToSimple(
    request.messages && request.messages.length > 0
      ? request.messages
      : [{ role: "user", content: request.prompt ?? "" }],
    request.systemPrompt,
  );
  const wireMessages: OpenAiPinnedPqcChatMessage[] = [
    ...(normalized.system ? [{ role: "system" as const, content: normalized.system }] : []),
    ...normalized.turns.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
    })),
  ];
  const promptText =
    request.prompt ??
    normalized.turns
      .filter((m) => m.role === "user")
      .map((m) => m.content)
      .join("\n")
      .slice(0, 4_000);

  const runDirectLocal = async (reasonCode: string): Promise<ClusterRoutedTurnResult> => {
    const local = pickLocalFallbackAdapter();
    if (!local) {
      throw new Error(
        `NO_LOCAL_FALLBACK_PROVIDER: Cannot execute local inference (${reasonCode}) because no local model is downloaded or available on this computer.`,
      );
    }
    if (local.readyWithoutDownload?.() === false) {
      throw new Error(
        `NO_LOCAL_FALLBACK_MODEL: Cannot execute local inference (${reasonCode}) because no local model is downloaded on this computer.`,
      );
    }
    const res = await local.complete({
      taskId,
      modelId: request.localModelId ?? request.modelId ?? "auto",
      systemPrompt: normalized.system || undefined,
      messages: normalized.turns,
      dataClassification: "local-only",
      ...(request.providerTools ? { tools: request.providerTools } : {}),
      maxTokens: request.maxTokens,
      temperature: request.temperature,
      signal: request.signal,
      onTextChunk: request.onTextChunk,
    });
    return {
      turnId: request.turnId ?? `local-${Date.now().toString(36)}`,
      executedOn: "local_fallback",
      failoverTriggered: false,
      routedLocalReason: null,
      failureCode: reasonCode,
      failoverMs: null,
      withinTarget: true,
      content: res.text,
      recoveredFromSealedCheckpoint: false,
      recoveredTokens: 0,
      recoveredToolCalls: 0,
      corruptedToolCalls: 0,
      mcp10Violations: 0,
      interruptedToolCallsRequiringReapproval: 0,
      circuit: {
        nodeId: "local",
        state: "closed",
        eventsLastHour: 0,
        failoversLastHour: 0,
        thermalEventsLastHour: 0,
        openedAtMs: null,
        cooldownRemainingMs: 0,
        reason: null,
        resetCount: 0,
      },
      peerId: null,
      negotiatedGroup: null,
      serverCertSha256: null,
      localFallbackProvider: local.id,
      ...(res.finishReason ? { finishReason: res.finishReason } : {}),
      ...(res.truncatedByLength || res.finishReason === "length" ? { truncatedByLength: true } : {}),
      ...(res.toolCalls && res.toolCalls.length > 0 ? { toolCalls: res.toolCalls } : {}),
    };
  };

  if (
    !canUsePrivateLan ||
    request.dataClassification === "local-only" ||
    request.sessionReadLocalOnly === true
  ) {
    return runDirectLocal("LOCAL_ONLY_POLICY");
  }

  if (!failoverController) {
    return runDirectLocal("NO_CLUSTER_FAILOVER_CONTROLLER");
  }

  await failoverController.load();
  let peer: ConfiguredClusterPeer | null = request.peerOverride ?? null;
  if (!peer && request.peerId) {
    peer = await failoverController.getConfiguredPeer(request.peerId);
  }
  if (!peer) {
    const peers = await failoverController.listConfiguredPeers();
    peer =
      peers.find((p) => isOpenAiCompatBackend(p.backend) && failoverController.isNodeRoutable(p.id)) ??
      peers.find((p) => isOpenAiCompatBackend(p.backend)) ??
      null;
  }
  if (!peer) {
    return runDirectLocal("NO_CLUSTER_PEERS_CONFIGURED");
  }

  const targetModel = request.modelId?.trim() || peer.modelId?.trim() || "auto";
  let negotiatedGroup: string | null = null;
  let serverCertSha256: string | null = null;
  let usedLocalProvider: ProviderKind | null = null;
  let localFinishReason: string | null = null;
  let localTruncatedByLength = false;
  const clusterEmittedToolCalls: { id: string; name: string; params: Record<string, unknown> }[] = [];
  let localEmittedToolCalls: { id: string; name: string; params: Record<string, unknown> }[] = [];

  const initialBudget = computeClusterInputBudget(request.contextWindow, request.maxTokens);
  const initialFit = fitWireMessagesToContext(wireMessages, request.tools ?? [], initialBudget);
  const fittedWireMessages: OpenAiPinnedPqcChatMessage[] = initialFit.messages;

  const result = await failoverController.runTurnWithFailover({
    turnId: request.turnId,
    conversationId: request.conversationId ?? `router-${taskId}`,
    nodeId: peer.id,
    modelId: targetModel,
    prompt: promptText,
    localModelTier: request.localModelTier ?? "9b",
    clusterStream: async (cb) => {
      const mergedController = new AbortController();
      const abortMerged = (): void => mergedController.abort();
      cb.signal.addEventListener("abort", abortMerged, { once: true });
      request.signal?.addEventListener("abort", abortMerged, { once: true });
      if (cb.signal.aborted || request.signal?.aborted) mergedController.abort();
      try {
        const peerTarget = {
          id: peer.id,
          host: peer.host,
          port: peer.port,
          certPinSha256: peer.certPinSha256,
          apiKey: request.apiKey,
          credentials: request.credentials,
        };
        let emittedAnyToken = false;
        const invokePeer = async (messagesForPeer: readonly OpenAiPinnedPqcChatMessage[]) => {
          const chatReq = {
            model: targetModel,
            messages: messagesForPeer,
            maxTokens: request.maxTokens,
            temperature: request.temperature,
            tools: request.tools,
          };
          const streamHooks = {
            signal: mergedController.signal,
            idleTimeoutMs: request.idleTimeoutMs,
            firstTokenTimeoutMs: request.firstTokenTimeoutMs,
            onToken: (delta: string) => {
              emittedAnyToken = true;
              cb.onToken(delta);
              request.onTextChunk?.(delta);
            },
            onToolCall: (call: ClusterToolCallRequest) => {
              clusterEmittedToolCalls.push({
                id: call.callId,
                name: call.toolName,
                params: call.args,
              });
              cb.onToolCall(call);
            },
            onTelemetry: (t: { gpuTempC: number; throttling: boolean }) => cb.onTelemetry(t),
          };
          return peer.backend === "mlx-distributed-byo" && tb5RdmaBridge
            ? await tb5RdmaBridge.streamPinnedTb5Peer(peerTarget, chatReq, streamHooks, {
                connectTimeoutMs: request.connectTimeoutMs,
              })
            : await streamOpenAiChatViaPinnedPqcTls(peerTarget, chatReq, streamHooks, {
                connectTimeoutMs: request.connectTimeoutMs,
              });
        };
        let streamRes;
        try {
          streamRes = await invokePeer(fittedWireMessages);
        } catch (err) {
          if (emittedAnyToken || !isClusterContextLengthError(err)) throw err;
          const reportedLimit = parseReportedContextLimit(err);
          if (reportedLimit !== null) {
            request.onLearnedContextWindow?.(reportedLimit);
          }
          const currentEst = estimateWireTokens(fittedWireMessages, request.tools ?? []);
          const retryBudget =
            reportedLimit !== null
              ? Math.max(
                  1_024,
                  Math.floor(reportedLimit * 0.75) -
                    Math.min(request.maxTokens ?? 1_024, Math.floor(reportedLimit * 0.25)),
                )
              : Math.max(1_024, Math.floor(currentEst * 0.55));
          const shrunk = fitWireMessagesToContext(
            fittedWireMessages,
            request.tools ?? [],
            retryBudget,
          );
          try {
            streamRes = await invokePeer(shrunk.messages);
          } catch (retryErr) {
            if (isClusterContextLengthError(retryErr)) {
              throw Object.assign(
                new Error(
                  `CONTEXT_LENGTH_EXCEEDED: Home Cluster peer "${peer.id}" rejected the prompt as too long even after shrinking to fit (${retryErr instanceof Error ? retryErr.message : String(retryErr)}).`,
                ),
                { code: "CONTEXT_LENGTH_EXCEEDED", contextLengthExceeded: true },
              );
            }
            throw retryErr;
          }
        }
        negotiatedGroup = streamRes.negotiatedGroup;
        serverCertSha256 = streamRes.serverCertSha256;
        return streamRes;
      } finally {
        cb.signal.removeEventListener("abort", abortMerged);
        request.signal?.removeEventListener("abort", abortMerged);
      }
    },
    localGenerate: async (ctx: LocalResumeContext): Promise<string> => {
      const local = pickLocalFallbackAdapter();
      if (!local) {
        throw new Error(
          `NO_LOCAL_FALLBACK_PROVIDER: Cluster failover for peer "${peer.id}" requires a registered local inference provider.`,
        );
      }
      if (local.readyWithoutDownload?.() === false) {
        throw new Error(
          `NO_LOCAL_FALLBACK_MODEL: Home Cluster peer "${peer.id}" could not complete the turn and no local model is downloaded on this computer to fall back to.`,
        );
      }
      usedLocalProvider = local.id;
      const priorCalls = request.priorCompletedToolCalls ?? [];
      const priorSideEffectResults = new Map<string, string>();
      for (const t of priorCalls) {
        if (!isReadOnlyClusterToolCall(t.toolName, t.args)) {
          priorSideEffectResults.set(clusterToolDedupeKey(t.toolName, t.args), t.resultText);
        }
      }
      for (const t of ctx.completedToolCalls) {
        if (!isReadOnlyClusterToolCall(t.toolName, t.args)) {
          const key = clusterToolDedupeKey(t.toolName, t.args);
          if (!priorSideEffectResults.has(key)) {
            priorSideEffectResults.set(key, "completed before failover");
          }
        }
      }
      for (const t of ctx.interruptedToolCalls) {
        if (!isReadOnlyClusterToolCall(t.toolName, t.args)) {
          const key = clusterToolDedupeKey(t.toolName, t.args);
          if (!priorSideEffectResults.has(key)) {
            priorSideEffectResults.set(key, "already dispatched before peer disconnect");
          }
        }
      }
      // Keep every tool available to the local fallback (so e.g. `read_file("b.txt")` works
      // after `read_file("a.txt")`), skip exact post-drop replays of prior side-effecting calls,
      // and clear superseded entries once a new mutating tool runs in between (so e.g.
      // "run tests -> fix -> run tests again" executes the verification run cleanly).
      const dedupedFallbackTools: ChatSessionModelFunctions | undefined = request.providerTools
        ? (() => {
            if (priorSideEffectResults.size === 0) return request.providerTools;
            const wrapped: Record<string, ChatSessionModelFunctions[string]> = {};
            for (const [name, fn] of Object.entries(request.providerTools)) {
              if (!fn) continue;
              wrapped[name] = {
                ...fn,
                handler: async (params: unknown) => {
                  const argsObj =
                    params && typeof params === "object" && !Array.isArray(params)
                      ? (params as Record<string, unknown>)
                      : {};
                  const mutating = !isReadOnlyClusterToolCall(name, argsObj);
                  const key = mutating ? clusterToolDedupeKey(name, argsObj) : "";
                  if (mutating) {
                    const prev = priorSideEffectResults.get(key);
                    if (prev !== undefined) {
                      return `[Already executed earlier in this turn — skipped duplicate call] ${prev}`;
                    }
                  }
                  const out = await fn.handler(params as never);
                  if (mutating) {
                    // Another change ran in between: supersede older pre-drop side effects.
                    priorSideEffectResults.clear();
                    priorSideEffectResults.set(
                      key,
                      typeof out === "string" ? out : JSON.stringify(out ?? ""),
                    );
                  }
                  return out;
                },
              } as ChatSessionModelFunctions[string];
            }
            return wrapped as ChatSessionModelFunctions;
          })()
        : undefined;
      const continuationMessages = buildLocalContinuationMessages(wireMessages, ctx);
      if (priorCalls.length > 0) {
        const summary = priorCalls
          .map(
            (t) =>
              `${t.toolName}(${canonicalJson(t.args)}) -> ${t.resultText.slice(0, 400)}`,
          )
          .join("; ");
        continuationMessages.push({
          role: "user",
          content: `Completed verified tool calls ALREADY executed in earlier steps of this turn (do NOT immediately repeat the same mutating call without an intervening change): ${summary}.`,
        });
      }
      const localRes = await local.complete({
        taskId,
        modelId: request.localModelId ?? request.modelId ?? "auto",
        systemPrompt: normalized.system || undefined,
        messages: continuationMessages,
        dataClassification: "local-only",
        ...(dedupedFallbackTools ? { tools: dedupedFallbackTools } : {}),
        maxTokens: request.maxTokens,
        temperature: request.temperature,
        signal: request.signal,
        onTextChunk: request.onTextChunk,
      });
      if (localRes.toolCalls && localRes.toolCalls.length > 0) {
        const keptCalls: typeof localRes.toolCalls = [];
        for (const tc of localRes.toolCalls) {
          const tcArgs =
            tc.params && typeof tc.params === "object" && !Array.isArray(tc.params)
              ? tc.params
              : {};
          if (isReadOnlyClusterToolCall(tc.name, tcArgs)) {
            keptCalls.push(tc);
            continue;
          }
          const key = clusterToolDedupeKey(tc.name, tcArgs);
          if (priorSideEffectResults.has(key)) {
            continue;
          }
          // A new mutating tool call supersedes prior pre-drop side effects for later calls in the batch.
          priorSideEffectResults.clear();
          priorSideEffectResults.set(key, "scheduled in local fallback");
          keptCalls.push(tc);
        }
        localEmittedToolCalls = keptCalls;
      } else {
        localEmittedToolCalls = [];
      }
      localFinishReason = localRes.finishReason ?? null;
      localTruncatedByLength =
        localRes.truncatedByLength === true || localRes.finishReason === "length";
      if (
        !localRes.text.trim() &&
        !ctx.partialOutput.trim() &&
        localEmittedToolCalls.length === 0
      ) {
        throw new Error(
          `LOCAL_FALLBACK_EMPTY_REPLY: Home Cluster peer "${peer.id}" could not complete the turn and local fallback returned an empty reply.`,
        );
      }
      return localRes.text;
    },
    toolGate: request.toolGate,
    executeTool: request.executeTool,
    classifyError: (err) => {
      if (isClusterContextLengthError(err)) return "CONTEXT_LENGTH_EXCEEDED";
      if (err instanceof ClusterAdapterError || err instanceof HomeClusterFabricError) return err.code;
      if (err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string") {
        return (err as { code: string }).code;
      }
      return "PEER_SOCKET_DROPPED";
    },
  });

  const emittedToolCalls =
    result.executedOn === "cluster" ? clusterEmittedToolCalls : localEmittedToolCalls;
  const effectiveFinishReason =
    result.executedOn === "cluster" ? (result.finishReason ?? null) : localFinishReason;
  const effectiveTruncatedByLength =
    result.executedOn === "cluster"
      ? effectiveFinishReason === "length"
      : localTruncatedByLength || effectiveFinishReason === "length";

  return {
    ...result,
    peerId: peer.id,
    negotiatedGroup,
    serverCertSha256,
    localFallbackProvider: usedLocalProvider,
    ...(effectiveFinishReason ? { finishReason: effectiveFinishReason } : {}),
    ...(effectiveTruncatedByLength ? { truncatedByLength: true } : {}),
    ...(emittedToolCalls.length > 0 ? { toolCalls: emittedToolCalls } : {}),
  };
}
