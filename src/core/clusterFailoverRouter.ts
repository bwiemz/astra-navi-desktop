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
import {
  clusterToolDedupeKey,
  ClusterTurnLedger,
  isReadOnlyClusterToolCall,
} from "./clusterTurnLedger.ts";
import { HomeClusterFabricError, type HomeClusterMtlsCredentials } from "./homeClusterFabric.ts";
import { ClusterAdapterError } from "./primaClusterAdapter.ts";
import type { Tb5RdmaBridge } from "./tb5RdmaBridge.ts";
import {
  normalizeMessagesToSimple,
  type DataClassification,
  type ProviderAdapter,
  type ProviderKind,
  type SimpleProviderMessage,
} from "./providers/types.ts";

export { clusterToolDedupeKey, isReadOnlyClusterToolCall };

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
  /**
   * What earlier steps of the same turn have done. Whoever passes it runs `providerTools`
   * through it (`ClusterTurnLedger.guard`) and gets every tool call the model makes back.
   */
  readonly turnLedger?: ClusterTurnLedger;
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
  handOverNote: string | null,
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
  if (ctx.partialOutput.length > 0 || handOverNote !== null) {
    const parts: string[] = [
      ctx.partialOutput.length > 0
        ? "Continue directly from your partial reply above without repeating it."
        : "The remote cluster peer dropped mid-turn before replying. Continue cleanly on this computer.",
    ];
    if (handOverNote !== null) parts.push(handOverNote);
    out.push({ role: "user", content: parts.join("\n") });
  }
  return out;
}

/** Writes down each change the peer has made while it is still streaming. */
function recordedExecuteTool(
  executeTool: NonNullable<ClusterRoutedTurnRequest["executeTool"]>,
  ledger: ClusterTurnLedger,
): (call: ClusterToolCallRequest) => Promise<unknown> {
  return async (call) => {
    const beganAt = Date.now();
    const result = await executeTool(call);
    ledger.record(call.toolName, call.args, result, beganAt);
    return result;
  };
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

  const ledger = request.turnLedger ?? new ClusterTurnLedger();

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
    // A step that has to stay on this computer takes the reply from the peer as a drop does.
    ledger.answering("local");
    const handOverNote = ledger.handOverNote();
    const res = await local.complete({
      taskId,
      modelId: request.localModelId ?? request.modelId ?? "auto",
      systemPrompt: normalized.system || undefined,
      messages:
        handOverNote === null
          ? normalized.turns
          : [...normalized.turns, { role: "user", content: handOverNote }],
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
              ledger.answering("cluster");
              emittedAnyToken = true;
              cb.onToken(delta);
              request.onTextChunk?.(delta);
            },
            onToolCall: (call: ClusterToolCallRequest) => {
              ledger.answering("cluster");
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
      // Only calls made while the peer was streaming can be cut off by the drop itself. Where
      // the caller runs the calls once the step is over, one from a dropped step never ran.
      if (request.executeTool) {
        for (const call of ctx.interruptedToolCalls) {
          ledger.record(
            call.toolName,
            call.args,
            "Already started when the other computer dropped out; how it ended is not known.",
          );
        }
      }
      ledger.answering("local");
      const fallbackTools =
        request.providerTools && !request.turnLedger
          ? ledger.guard(request.providerTools)
          : request.providerTools;
      const continuationMessages = buildLocalContinuationMessages(
        wireMessages,
        ctx,
        ledger.handOverNote(),
      );
      const localRes = await local.complete({
        taskId,
        modelId: request.localModelId ?? request.modelId ?? "auto",
        systemPrompt: normalized.system || undefined,
        messages: continuationMessages,
        dataClassification: "local-only",
        ...(fallbackTools ? { tools: fallbackTools } : {}),
        maxTokens: request.maxTokens,
        temperature: request.temperature,
        signal: request.signal,
        onTextChunk: request.onTextChunk,
      });
      // A caller that keeps no ledger could not tell a call that already ran from a new one.
      localEmittedToolCalls = [];
      for (const call of localRes.toolCalls ?? []) {
        const isKept = request.turnLedger !== undefined;
        if (isKept || !(await ledger.isHeldRepeat(call.name, call.params))) {
          localEmittedToolCalls.push(call);
        }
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
    ...(request.executeTool
      ? { executeTool: recordedExecuteTool(request.executeTool, ledger) }
      : {}),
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
