import type { ChatHistoryItem } from "node-llama-cpp";
import {
  ACSE_LIVE_VOICE_FORBIDDEN,
  isAcseTurnModeAllowed,
  type AcseSampleInput,
  type AcseTurnMode,
  type AcseVerificationOutcome,
  type AsyncAcseCalibrator,
} from "../asyncAcseCalibration.ts";
import {
  computeStreamingSpanEntropy,
  evaluateConformalAbstention,
  evaluateSinglePassConformalAbstention,
  runConditionalKleSampling,
  type ConformalAbstentionDecision,
  type ConformalCalibrationStore,
  type ConformalModelTier,
} from "../conformalCalibration.ts";
import { withoutSecrets } from "../learner.ts";
import {
  isLoopbackProbeUrl,
  LlamaHiddenStateProbeClient,
  type HiddenStateProbeEvaluation,
} from "../llamaHiddenStateProbe.ts";
import type { TokenLogprobEntry } from "../llamaServerBackend.ts";
import { stripThinkingBlocks } from "../openaiBackend.ts";
import { TOOLS } from "../permissions.ts";
import {
  createSessionStateHandle,
  sealSemanticContextDelta,
  type EncryptedSemanticContextDelta,
  type SessionStateHandle,
} from "../sentinelFabricSeam.ts";
import { historyWithMarksStubbed, type MarkedTurn } from "../theseTwo/markedPrompt.ts";
import type { TracedCall } from "../trace.ts";
import type { TurnHookContext } from "../turnHooks.ts";
import { inferConformalModelTierFromHint } from "./brainHelpers.ts";
import type { BrainDeps } from "./brainTypes.ts";

export interface StrictVerifiedConfig {
  enabled: boolean;
  conformalAlpha: number;
  enableHiddenStateProbe: boolean;
  calibrationPath: string;
  hiddenStateProbeUrl: string;
}

export async function runAsyncAcseVerificationHelper(
  deps: Pick<BrainDeps, "engine">,
  calibrator: AsyncAcseCalibrator,
  input: {
    turnMode: AcseTurnMode;
    prompt: string;
    primaryReply?: string;
    sampleCount?: number;
    alpha?: number;
    prebuiltSamples?: readonly (string | AcseSampleInput)[];
    sampleCandidate?: (sampleIndex: number) => Promise<string | AcseSampleInput>;
    signal?: AbortSignal;
  },
): Promise<AcseVerificationOutcome> {
  if (!isAcseTurnModeAllowed(input.turnMode)) {
    return {
      ok: false,
      blocked: true,
      errorCode: ACSE_LIVE_VOICE_FORBIDDEN,
      turnMode: String(input.turnMode),
      samplesDrawn: 0,
      reason: `${ACSE_LIVE_VOICE_FORBIDDEN}: Brain refused multi-sample ACSE on forbidden turnMode.`,
    };
  }
  const sideQuestion = deps.engine.sideQuestion?.bind(deps.engine);
  return calibrator.verify({
    turnMode: input.turnMode,
    primaryReply: input.primaryReply,
    sampleCount: input.sampleCount,
    alpha: input.alpha,
    prebuiltSamples: input.prebuiltSamples,
    sampleCandidate:
      input.sampleCandidate ??
      (sideQuestion
        ? async (idx) => {
            const raw = await sideQuestion(
              `Provide a concise, factually grounded independent answer (#${idx + 1}).`,
              input.prompt,
              input.signal,
            );
            return typeof raw === "string" ? stripThinkingBlocks(raw).trim() : "";
          }
        : undefined),
  });
}

export function exportSemanticContextDeltaHelper(ctx: {
  deps: Pick<BrainDeps, "config" | "engine">;
  activeTaskId: string;
  containsTaintedContext: boolean;
  input: {
    deviceId: string;
    targetDeviceId: string;
    keyBytes32: Buffer;
    activeIntentIds?: readonly string[];
  };
}): { handle: SessionStateHandle; sealed: EncryptedSemanticContextDelta } {
  // His marks (8A) never leave this PC, even mid-turn while the history still holds them.
  const history = historyWithMarksStubbed(ctx.deps.engine.getHistory());
  const bullets = history
    .filter((item) => item.type === "user" || item.type === "model")
    .slice(-6)
    .map((item) => {
      const raw =
        item.type === "user"
          ? item.text
          : item.response.map((part) => (typeof part === "string" ? part : "")).join(" ");
      return withoutSecrets(raw).replace(/\s+/g, " ").trim().slice(0, 260);
    })
    .filter((line) => line.length > 0);
  const fingerprintSource = bullets.join("\n") || "empty-session";
  const handle = createSessionStateHandle({
    sessionId: ctx.activeTaskId || "default",
    deviceId: ctx.input.deviceId,
    modelId: ctx.deps.config.value.brain,
    stateKind: "semantic_summary_only",
    stateFingerprintSource: fingerprintSource,
    tokenCount: ctx.deps.engine.meter?.()?.held ?? 0,
    containsTaintedContext: ctx.containsTaintedContext,
  });
  const sealed = sealSemanticContextDelta(
    {
      sourceSessionId: handle.sessionId,
      sourceDeviceId: handle.deviceId,
      targetDeviceId: ctx.input.targetDeviceId,
      baseStateDigestSha256: handle.stateDigestSha256,
      summaryBullets: bullets.length > 0 ? bullets : ["Active Astra conversation session."],
      activeIntentIds: [...(ctx.input.activeIntentIds ?? [])].slice(0, 16),
      tainted: handle.containsTaintedContext,
    },
    ctx.input.keyBytes32,
  );
  return { handle, sealed };
}

export function readStrictVerifiedConfigHelper(
  deps: Pick<BrainDeps, "config" | "strictVerifiedMode">,
): StrictVerifiedConfig {
  const rawCfg = (deps.config.value as Record<string, unknown>)["strictVerifiedMode"];
  const rec =
    rawCfg && typeof rawCfg === "object" && !Array.isArray(rawCfg)
      ? (rawCfg as Record<string, unknown>)
      : null;
  const overrideEnabled =
    typeof deps.strictVerifiedMode === "function"
      ? deps.strictVerifiedMode()
      : deps.strictVerifiedMode;
  const enabled =
    overrideEnabled !== undefined ? overrideEnabled === true : rec?.["enabled"] === true;
  const rawAlpha = rec?.["conformalAlpha"];
  const conformalAlpha =
    typeof rawAlpha === "number" && Number.isFinite(rawAlpha) && rawAlpha > 0 && rawAlpha < 1
      ? rawAlpha
      : 0.1;
  return {
    enabled,
    conformalAlpha,
    enableHiddenStateProbe: rec?.["enableHiddenStateProbe"] === true,
    calibrationPath:
      typeof rec?.["calibrationPath"] === "string" ? rec["calibrationPath"].trim() : "",
    hiddenStateProbeUrl:
      typeof rec?.["hiddenStateProbeUrl"] === "string" ? rec["hiddenStateProbeUrl"].trim() : "",
  };
}

export function inferConformalModelTierHelper(
  deps: Pick<BrainDeps, "config" | "engine">,
  activeTaskId: string,
): ConformalModelTier {
  const candidates: Array<string | undefined> = [
    deps.config.value.brain,
    deps.config.value.inference?.model,
    deps.config.value.inference?.managedLlamaServer?.modelId,
    deps.config.value.inference?.managedLlamaServer?.modelPath,
  ];
  try {
    const loc = deps.engine.effectiveLocality?.(activeTaskId);
    if (loc?.label) candidates.push(loc.label);
  } catch {
    // Minimal engine test stubs may omit effectiveLocality.
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    const tier = inferConformalModelTierFromHint(candidate);
    if (tier !== "default") return tier;
  }
  return "default";
}

export async function evaluateTurnConformalPreEmissionHelper(ctx: {
  deps: Pick<BrainDeps, "config" | "engine" | "recall" | "hiddenStateProbeClient">;
  ensureCalibrationLoaded: () => Promise<ConformalCalibrationStore>;
  inferTier: () => ConformalModelTier;
  activeTurnLeavesMachine: boolean;
  samplerAsk: (userText: string) => { text: string; marked: boolean } | null;
  askSampler: (
    instructions: string,
    ask: { text: string; marked: boolean },
    signal: AbortSignal | undefined,
  ) => Promise<string | null>;
  getTurnProbeClient: () => LlamaHiddenStateProbeClient | null;
  setTurnProbeClient: (client: LlamaHiddenStateProbeClient | null) => void;
  setLastHiddenStateProbeEval: (ev: HiddenStateProbeEvaluation | null) => void;
  setLastConformalDecision: (decision: ConformalAbstentionDecision | null) => void;
  input: {
    candidateReply: string;
    userText: string;
    tokenLogprobs: readonly TokenLogprobEntry[];
    strictVerified: boolean;
    isVoiceTurn?: boolean;
    hiddenStateProbeUrl: string;
    session: unknown;
    hookCtx: TurnHookContext | null;
    signal: AbortSignal;
  };
}): Promise<{
  decision: ConformalAbstentionDecision | null;
  probeEval: HiddenStateProbeEvaluation | null;
}> {
  const { deps, input } = ctx;
  const inlineTelemetry = input.hookCtx?.flags.hiddenStateTelemetry;
  if (input.tokenLogprobs.length === 0 && inlineTelemetry === undefined) {
    return { decision: null, probeEval: null };
  }

  const store = await ctx.ensureCalibrationLoaded();
  const tier = ctx.inferTier();
  const profile = store.getProfile(tier);

  if (!deps.hiddenStateProbeClient) {
    const sessionProbeCfg = (
      input.session as {
        getLoopbackProbeClientConfig?: () => {
          baseUrl: string;
          fetchImpl: typeof fetch;
        } | null;
      }
    ).getLoopbackProbeClientConfig?.();
    if (sessionProbeCfg && isLoopbackProbeUrl(sessionProbeCfg.baseUrl)) {
      ctx.setTurnProbeClient(
        new LlamaHiddenStateProbeClient({
          baseUrl: sessionProbeCfg.baseUrl,
          fetchImpl: sessionProbeCfg.fetchImpl,
        }),
      );
    } else if (input.hiddenStateProbeUrl && isLoopbackProbeUrl(input.hiddenStateProbeUrl)) {
      ctx.setTurnProbeClient(
        new LlamaHiddenStateProbeClient({
          baseUrl: input.hiddenStateProbeUrl,
        }),
      );
    }
  }

  const tier1 =
    input.tokenLogprobs.length > 0 ? computeStreamingSpanEntropy(input.tokenLogprobs) : null;
  if (input.hookCtx) {
    input.hookCtx.flags.tokenLogprobs = [...input.tokenLogprobs];
    input.hookCtx.flags.tier1EntropyReport = tier1;
  }

  const useSinglePassVoice =
    input.isVoiceTurn === true &&
    deps.config.value.truthfulness?.singlePassAbstentionEnabled !== false;
  let kleResult = null;
  // On a marked turn, null where the side question would not stay on this PC: no KLE then.
  const ask = ctx.samplerAsk(input.userText);
  if (
    !useSinglePassVoice &&
    tier1 &&
    tier1.shouldEscalateToKle &&
    !ctx.activeTurnLeavesMachine &&
    typeof deps.engine.sideQuestion === "function" &&
    ask !== null
  ) {
    const kleRun = await runConditionalKleSampling({
      primaryReply: input.candidateReply,
      tier1,
      embedder: deps.recall?.embedder ?? null,
      sampleAlternative: async (idx) => {
        const alt = await ctx.askSampler(
          `Answer concisely and accurately (independent check #${idx + 1}).`,
          ask,
          input.signal,
        );
        return typeof alt === "string" ? stripThinkingBlocks(alt).trim() : "";
      },
    });
    kleResult = kleRun.kle;
    if (input.hookCtx) {
      input.hookCtx.flags.tier2KleResult = kleResult;
    }
  }

  let probeEval: HiddenStateProbeEvaluation | null = null;
  let probeUncertainty: number | null = null;
  const activeProbeClient = deps.hiddenStateProbeClient ?? ctx.getTurnProbeClient();
  if (activeProbeClient) {
    probeEval = await activeProbeClient.evaluate({
      tokenLogprobs: input.tokenLogprobs,
      kle: kleResult,
      inlineTelemetry,
    });
    ctx.setLastHiddenStateProbeEval(probeEval);
    if (input.hookCtx) {
      input.hookCtx.flags.hiddenStateProbeEval = probeEval;
    }
    if (probeEval.mode === "patched_hidden_state") {
      probeUncertainty = probeEval.uncertainty;
    }
  }

  const decision = useSinglePassVoice
    ? evaluateSinglePassConformalAbstention({
        replyText: input.candidateReply,
        tokenLogprobs: input.tokenLogprobs,
        profile,
        strictVerifiedMode: input.strictVerified,
        abstentionInflationCeiling: deps.config.value.truthfulness?.abstentionInflationCeiling,
      })
    : evaluateConformalAbstention({
        replyText: input.candidateReply,
        profile,
        tier1,
        kle: kleResult,
        probeUncertainty,
        strictVerifiedMode: input.strictVerified,
      });
  ctx.setLastConformalDecision(decision);
  if (input.hookCtx) {
    input.hookCtx.flags.conformalDecision = decision;
  }
  return { decision, probeEval };
}

export function buildTurnEvidenceTextHelper(ctx: {
  currentMessage: string;
  requestOwnWords: string;
  recentUserItems: readonly Extract<ChatHistoryItem, { type: "user" }>[];
  turnMarks: MarkedTurn | null;
  tracedCalls: readonly TracedCall[];
  turnEphemeralToolOutputs: readonly { tool: string; text: string }[];
  forMemoryWrite: boolean;
}): string {
  const { forMemoryWrite } = ctx;
  const parts: string[] = [];
  if (ctx.currentMessage.trim()) parts.push(ctx.currentMessage);
  if (ctx.requestOwnWords.trim() && ctx.requestOwnWords.trim() !== ctx.currentMessage.trim()) {
    parts.push(ctx.requestOwnWords);
  }
  for (const u of ctx.recentUserItems) {
    if (u.text?.trim()) parts.push(u.text);
  }
  // His marks (8A) as that model call had them, and the facts worked out between them: so her
  // reply may quote them. Never for a note: text he only marked grounds nothing she keeps.
  if (ctx.turnMarks !== null && !forMemoryWrite) {
    parts.push(ctx.turnMarks.block, ...ctx.turnMarks.evidence.map((line) => line.text));
  }
  for (const call of ctx.tracedCalls) {
    if (forMemoryWrite && call.tool === TOOLS.remember) continue;
    if (call.input && !forMemoryWrite) parts.push(call.input);
    if (call.result) parts.push(call.result);
  }
  for (const out of ctx.turnEphemeralToolOutputs) {
    if (forMemoryWrite && out.tool === TOOLS.remember) continue;
    if (out.text) parts.push(out.text);
  }
  return parts.join("\n");
}
