import { TurnTicket, type Brain, type TurnModelOverride } from "../../core/brain.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { SafetySubsystemHandle } from "../../core/costAudit.ts";
import type { LocalEngine } from "../../core/engine.ts";
import type { EnvironmentFacts } from "../../core/environment.ts";
import type { FastFollowUps } from "../../core/fastFollowUps.ts";
import type { FastVoiceCommandResult } from "../../core/fastVoiceCommands.ts";
import type { ModelRouter } from "../../core/modelRouter.ts";
import {
  classifyInferenceEndpoint,
  offMachineConsentKey,
  type EffectiveInferenceLocality,
} from "../../core/openaiBackend.ts";
import { isQueueTaskId } from "../../core/queueTaskId.ts";
import type { SpatialContextBinder } from "../../core/spatialBinding.ts";
import { getTruthChecksReady } from "../../core/truthCheckWarmUp.ts";
import type { BrainEvent } from "../../shared/ipc.ts";
import { unlessAborted } from "../abortableWaits.ts";
import {
  answerFastVoiceFirst,
  withPointerText,
  type ChatHoldController,
  type ChatSendInput,
  type ChatSendResult,
} from "../handlers/chatHoldHandlers.ts";
import { isValidProviderKind, VALID_PROVIDER_KINDS } from "../handlers/providerChoices.ts";
import type { DaemonIpcServer } from "../ipcServer.ts";
import type { DaemonUiBridge } from "../runtimeTypes.ts";

export const NO_MODEL_GUIDANCE =
  "No AI model is running or downloaded yet. Open Astra Desktop (60-Second Setup) to download a local model, import one with `astra models import-hf <repoId>` or `astra models bind-local <file.gguf>`, or pass `--model <provider:model>` to use a configured backend.";

const UNREACHABLE_OR_MISSING_MODEL_RE =
  /^(?:TypeError:\s*)?fetch failed\b|ECONNREFUSED|EADDRNOTAVAIL|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|socket hang up|no local model is on this machine|the model file .+ does not exist/i;

export function formatChatModelError(
  rawMessage: string,
  opts: {
    hasConfiguredModel: boolean;
    provider?: string;
    baseUrl?: string;
    modelOverride?: string;
  },
): string {
  const trimmed = rawMessage.trim();
  if (!UNREACHABLE_OR_MISSING_MODEL_RE.test(trimmed)) {
    return rawMessage;
  }
  if (!opts.hasConfiguredModel) {
    return NO_MODEL_GUIDANCE;
  }
  const target = opts.modelOverride
    ? ` (${opts.modelOverride})`
    : opts.baseUrl
      ? ` (${opts.baseUrl})`
      : opts.provider
        ? ` (${opts.provider})`
        : "";
  return `Could not reach the configured AI model backend${target} (${trimmed}). Make sure the model server is running, open Astra Desktop to download a local model, or pass \`--model <provider:model>\` to use another configured backend.`;
}

export interface ChatDispatchContext {
  config: ConfigStore;
  uiBridge: DaemonUiBridge;
  chatHold: ChatHoldController;
  offMachineConsentedTargets: Set<string>;
  brainEventListeners: Set<(event: BrainEvent) => void>;
  getBrain: () => Brain | null;
  getEngine: () => LocalEngine | null;
  getModelRouter: () => ModelRouter | null;
  getSpatialBinder: () => SpatialContextBinder | null;
  getSafetyHandle: () => SafetySubsystemHandle | null;
  getEnvironment: () => EnvironmentFacts | null;
  getFastFollowUps: () => FastFollowUps | null;
  getIpcServer: () => DaemonIpcServer | null;
  getWorkspaceDir: () => string;
  herPrivateDirs: () => string[];
  describeModelOverrideLocality: (override: TurnModelOverride) => EffectiveInferenceLocality;
  routeLocality: (taskId?: string) => EffectiveInferenceLocality;
  handleFastVoiceUtterance: (
    utterance: string,
    options?: {
      away?: boolean;
      dryRun?: boolean;
      overReadOut?: boolean;
    },
  ) => Promise<FastVoiceCommandResult>;
  setLastTurnEndedAtMs: (ts: number) => void;
  enqueueChatTurn: <T>(fn: () => Promise<T>) => Promise<T>;
}

export async function dispatchDaemonChat(
  ctx: ChatDispatchContext,
  params: ChatSendInput,
  onEvent?: (event: string, params: unknown) => void,
): Promise<ChatSendResult> {
  const initialBrain = ctx.getBrain();
  if (!initialBrain) throw new Error("Brain is not initialized.");
  const text = typeof params.text === "string" ? params.text : "";
  if (!text.trim()) throw new Error("chat.send requires non-empty text.");
  const taskId =
    typeof params.taskId === "string" && params.taskId.trim() ? params.taskId.trim() : "default";
  // Resolve preview / dry-run mode BEFORE fast voice dispatch or any action runs.
  const dryRun = params.dryRun === true || initialBrain.isDryRunMode();
  if (params.spoken === true && params.fastPathTried !== true) {
    const fast = await answerFastVoiceFirst(
      (utterance, options) => ctx.handleFastVoiceUtterance(utterance, options),
      {
        text: params.heardRaw ?? text,
        away: params.away === true,
        dryRun,
        ...(params.overReadOut === true ? { overReadOut: true } : {}),
      },
      onEvent,
    );
    if (fast) {
      return { ok: true, taskId, reply: fast.reply, ...(fast.dryRun ? { dryRun: true } : {}) };
    }
  }
  let parsedOverride: TurnModelOverride | undefined;
  if (params.modelOverride !== undefined) {
    const colon = params.modelOverride.indexOf(":");
    if (colon <= 0) {
      throw new Error(
        `Invalid modelOverride "${params.modelOverride}": expected <provider:modelId>.`,
      );
    }
    const providerRaw = params.modelOverride.slice(0, colon).trim();
    const modelId = params.modelOverride.slice(colon + 1).trim();
    if (!isValidProviderKind(providerRaw) || !modelId) {
      throw new Error(
        `Invalid modelOverride "${params.modelOverride}": provider must be one of ${VALID_PROVIDER_KINDS.join(", ")} with a non-empty modelId.`,
      );
    }
    if (
      (providerRaw === "openai" || providerRaw === "anthropic" || providerRaw === "gemini") &&
      ctx.config.value.providers[providerRaw].enabled !== true
    ) {
      throw new Error(
        `Cloud provider "${providerRaw}" is disabled by default. Enable providers.${providerRaw}.enabled in config or Settings before using it.`,
      );
    }
    parsedOverride = { provider: providerRaw, modelId };
  }

  const effectiveText = withPointerText(text, params.pointerContext, ctx.getSpatialBinder());

  // The model consent was given for: the one the caller names, else where the message
  // would go now, as it is received. Fixed here, not when the turn runs: a message that
  // waits behind another turn, or for the user to answer, is not carried on to a model
  // the task was moved to meanwhile.
  const consentTarget =
    params.cloudConsent !== true
      ? undefined
      : params.cloudConsentTarget?.trim() ||
        offMachineConsentKey(
          parsedOverride
            ? ctx.describeModelOverrideLocality(parsedOverride)
            : ctx.routeLocality(taskId),
        );

  const executeTurn = async (): Promise<ChatSendResult> => {
    const brain = ctx.getBrain();
    if (!brain) throw new Error("Brain is not initialized.");
    const modelRouter = ctx.getModelRouter();
    const engine = ctx.getEngine();

    if (
      !parsedOverride &&
      (ctx.config.value.inference.provider !== "openai-compatible" ||
        Boolean(modelRouter?.getExplicitBinding(taskId)))
    ) {
      const activeBinding = modelRouter?.getExplicitBinding(taskId);
      if (
        activeBinding &&
        (activeBinding.provider === "openai" ||
          activeBinding.provider === "anthropic" ||
          activeBinding.provider === "gemini") &&
        ctx.config.value.providers[activeBinding.provider].enabled !== true
      ) {
        const loopbackCheck = activeBinding.baseUrl
          ? classifyInferenceEndpoint(activeBinding.baseUrl)
          : null;
        const isExplicitLoopback = Boolean(
          activeBinding.provider === "openai" &&
            loopbackCheck?.ok &&
            loopbackCheck.scope === "local-loopback",
        );
        if (!isExplicitLoopback) {
          throw new Error(
            `Cloud provider "${activeBinding.provider}" is disabled by default. Enable providers.${activeBinding.provider}.enabled in config or Settings before using it.`,
          );
        }
      }
    }

    const routeBinding = parsedOverride ?? modelRouter?.getExplicitBinding(taskId);
    const hasBoundNonLocal = Boolean(routeBinding && routeBinding.provider !== "local-llama");
    const hasRemoteInference =
      !routeBinding &&
      ctx.config.value.inference.provider === "openai-compatible" &&
      ctx.config.value.inference.baseUrl.trim().length > 0;
    // A one-off model is not bound yet here, so a local override is checked directly.
    const hasLocalModel = engine
      ? await (parsedOverride ? engine.hasLocalModel() : engine.isDownloaded())
      : false;
    const hasConfiguredModel = hasBoundNonLocal || hasRemoteInference || hasLocalModel;

    if (dryRun && !hasConfiguredModel) {
      const safetyServices = brain.getSafetyServices();
      const safetyHandle = ctx.getSafetyHandle();
      const costAudit = safetyHandle?.costAudit ?? safetyServices.costAudit;
      const reply = `[DRY-RUN] No AI model is running or downloaded yet, so Astra cannot answer or preview tool actions. Open Astra Desktop (60-Second Setup) to download a local model, import one with \`astra models import-hf <repoId>\` or \`astra models bind-local <file.gguf>\`, or pass \`--model <provider:model>\` to use a configured backend.`;
      costAudit?.record({
        taskId,
        kind: "dry_run",
        seenSummary: "Dry-run skipped: no AI model configured",
        disclosedDataKinds: [],
        disclosedTargets: [],
        dryRun: true,
      });
      onEvent?.("brain:event", { type: "text", delta: reply });
      onEvent?.("brain:event", { type: "done" });
      const ipcServer = ctx.getIpcServer();
      ipcServer?.broadcastEvent("brain:event", { type: "text", delta: reply });
      ipcServer?.broadcastEvent("brain:event", { type: "done" });
      return { ok: true, taskId, reply, dryRun: true };
    }

    const hasStubbedBrain =
      Object.prototype.hasOwnProperty.call(brain, "send") ||
      (engine !== null && Object.prototype.hasOwnProperty.call(engine, "nativeLocalSession"));
    if (
      !dryRun &&
      !hasConfiguredModel &&
      !hasStubbedBrain &&
      ctx.uiBridge.supportsPermissionPrompts !== true
    ) {
      throw new Error(NO_MODEL_GUIDANCE);
    }

    const effectiveLoc = parsedOverride
      ? ctx.describeModelOverrideLocality(parsedOverride)
      : ctx.routeLocality(taskId);
    // A dry run's prompt goes to its model too: it needs the same consent.
    if (effectiveLoc.leavesMachine) {
      const consentKey = offMachineConsentKey(effectiveLoc);
      // `cloudConsent` covers this message's turn only and is handed to the brain with it.
      if (
        params.cloudConsent !== true &&
        !ctx.offMachineConsentedTargets.has(consentKey) &&
        !brain.hasOffMachineConsent(consentKey)
      ) {
        if (ctx.uiBridge.supportsPermissionPrompts !== true || params.away === true) {
          throw new Error(
            `Off-machine inference consent required for ${effectiveLoc.provider} (${effectiveLoc.host ?? effectiveLoc.scope}). Pass --consent-remote (CLI) or cloudConsent: true (RPC), or approve in the desktop UI.`,
          );
        }
      }
    }

    const prevTaskId = engine?.getActiveTask();
    engine?.setActiveTask(taskId);
    if (engine && prevTaskId !== taskId && !parsedOverride) {
      ctx.uiBridge.onRouteChanged?.();
    }
    const chunks: string[] = [];
    let turnError: string | null = null;
    // Followed to the end of this message's own turn, not of whatever else she is doing.
    const ticket = new TurnTicket();
    const listener = (ev: BrainEvent): void => {
      // Another turn's words, questions or errors (the user's own chat) are not this reply. His
      // marks (8A) stay on this PC: never to this caller, which may be his phone or the LAN.
      if (!brain.isCurrentTurn(ticket) || ev.type === "marks") return;
      onEvent?.("brain:event", ev);
      if (ev.type === "text") {
        chunks.push(ev.delta);
      } else if (ev.type === "error") {
        turnError = ev.message;
      }
    };
    // Checked right before the send, with nothing awaited in between: an abort after
    // this point finds the turn begun (or waiting in line) and stops it there.
    if (params.signal?.aborted) throw new Error("Stopped before the turn began.");
    ctx.brainEventListeners.add(listener);
    try {
      // His words go to the brain, so a "make that fifteen" after them is not about her timer. A
      // queued job's turn (`queue`, `queue:<id>`) is one the queue started, not his words now.
      // Not for words heard over her read-out: they may be her own echo, so the memory stays.
      if (!dryRun && !isQueueTaskId(taskId) && params.overReadOut !== true) {
        ctx.getFastFollowUps()?.clear();
      }
      // Done long ago, unless he writes in her first seconds: then while the model reads his words.
      void getTruthChecksReady();
      const taken = brain.send(effectiveText, {
        spoken: params.spoken === true,
        ...(params.vocalTone ? { vocalTone: params.vocalTone } : {}),
        ...(typeof params.vocalToneConfidence === "number" &&
        Number.isFinite(params.vocalToneConfidence)
          ? { vocalToneConfidence: params.vocalToneConfidence }
          : {}),
        ...(params.overReadOut === true ? { overReadOut: true } : {}),
        ...ctx.chatHold.turnOptions(params),
        away: params.away === true,
        taskId,
        ticket,
        ...(dryRun ? { dryRun: true } : {}),
        // Consent covers the model it was given for, not one the task was moved to while
        // the message waited, nor another one the turn escalates to: the brain refuses a
        // turn whose model does not match, and records it as blocked.
        ...(consentTarget !== undefined
          ? { cloudConsent: true, cloudConsentTarget: consentTarget }
          : {}),
        ...(params.allowHistoryTransfer === true ? { allowHistoryTransfer: true } : {}),
        // The brain binds a one-off model for this message's own turn and takes it off
        // before the next one starts, so messages queued behind it keep their model.
        ...(parsedOverride ? { modelOverride: parsedOverride } : {}),
      });
      if (taken === false) {
        throw new Error(
          "She did not take the message: she is closing, or already has a few waiting. Give her a moment and send it again.",
        );
      }
      if (taken) {
        const outcome = await unlessAborted(
          ticket.settled,
          params.signal,
          "Stopped while waiting for the turn.",
        );
        if (outcome === "dropped") throw new Error("The message was dropped before its turn.");
      }
    } finally {
      ctx.setLastTurnEndedAtMs(Date.now());
      ctx.brainEventListeners.delete(listener);
    }
    if (turnError !== null) {
      throw new Error(
        formatChatModelError(turnError, {
          hasConfiguredModel,
          provider: routeBinding?.provider ?? ctx.config.value.inference.provider,
          baseUrl:
            !routeBinding && ctx.config.value.inference.provider === "openai-compatible"
              ? ctx.config.value.inference.baseUrl
              : undefined,
          modelOverride: params.modelOverride,
        }),
      );
    }
    return {
      ok: true,
      taskId,
      reply: chunks.join(""),
      ...(dryRun ? { dryRun: true } : {}),
    };
  };

  return ctx.enqueueChatTurn(executeTurn);
}
