import {
  enforceOutcomeSpeechHonesty,
  OutcomeLedger,
  outcomePromptDirective,
  type CharacterStateFrame,
  type CharacterStateMachine,
  type OutcomeMismatchTelemetryEvent,
  type OutcomeSpeechHonestyResult,
} from "./characterState.ts";
import {
  computeStreamingSpanEntropy,
  evaluateConformalAbstention,
  runConditionalKleSampling,
  type ConformalAbstentionDecision,
  type ConformalCalibrationProfile,
  type ConformalCalibrationStore,
  type ConformalModelTier,
  type StreamingEntropyOptions,
} from "./conformalCalibration.ts";
import type { Embedder } from "./embedder.ts";
import type { LlamaHiddenStateProbeClient } from "./llamaHiddenStateProbe.ts";
import type { TokenLogprobEntry } from "./llamaServerBackend.ts";
import type { MoodStateChannel } from "./moodStream.ts";
import { TOOLS, type PolicyContext, type ToolSequenceGuard } from "./permissions.ts";
import { evaluatePlanConsensus, type PlanCandidate, type PlanConsensusResult } from "./planConsensus.ts";
import type { SemanticCacheLookupResult, SemanticCommandCache } from "./semanticCache.ts";
import {
  buildObservedStepsFromToolCalls,
  type DistillObservationResult,
  type PostMissionSkillDistiller,
} from "./skillEvolution.ts";
import { buildToolReceiptsFromCalls } from "./runtimeTruth/receiptEvidence.ts";
import { backedByItsWords } from "./runtimeTruth/receiptMatching.ts";
import type { VerifiedToolReceipt } from "./runtimeTruth/types.ts";
import type { TracedCall } from "./trace.ts";

/**
 * Shared context passed through optional experimental turn hooks in `Brain`.
 * Hooks remain opt-in and feature-flagged so default behavior is unchanged.
 */
export interface TurnHookContext {
  userText: string;
  spoken: boolean;
  isEvent: boolean;
  away: boolean;
  readOutsideText: boolean;
  handsOff: boolean;
  offeredTools: string[];
  usedTools: string[];
  /** Real traced tool invocations and results from this turn, when available. */
  tracedCalls?: readonly TracedCall[];
  /** Authoritative per-turn ledger of classified tool outcomes (drafted vs verified_sent vs complete). */
  outcomeLedger?: OutcomeLedger;
  /** Result of drafted-vs-sent speech honesty enforcement for this turn. */
  outcomeHonesty?: OutcomeSpeechHonestyResult;
  /** Synchronized multi-modal character state frame produced for this turn. */
  characterStateFrame?: CharacterStateFrame;
  replyText: string;
  falseClaim: boolean;
  cachedHit?: SemanticCacheLookupResult;
  consensusVerdict?: PlanConsensusResult;
  flags: Record<string, unknown>;
}

export interface BeforeRouteDecision {
  /** Short-circuit reply without invoking the model (for verified safe cache hits). */
  shortCircuitReply?: string;
  /** Optional allowlist narrowing the offered tools for this turn. */
  offeredTools?: string[];
}

export interface AfterPlanDecision {
  requireManualReview?: boolean;
  consensusVerdict?: PlanConsensusResult;
  /** Rewritten honest reply text when outcome honesty guard intervened. */
  guardedReplyText?: string;
  /** Optional caution notice surfaced beneath a streamed reply when a delivery claim was guarded. */
  cautionNotice?: string;
  outcomeHonesty?: OutcomeSpeechHonestyResult;
  characterStateFrame?: CharacterStateFrame;
}

export interface TurnHook {
  readonly id: string;
  beforeRoute?(
    ctx: TurnHookContext,
  ): Promise<BeforeRouteDecision | undefined> | BeforeRouteDecision | undefined;
  afterPlan?(
    ctx: TurnHookContext,
  ): Promise<AfterPlanDecision | undefined> | AfterPlanDecision | undefined;
  beforeCommit?(ctx: TurnHookContext): unknown;
}

/**
 * Error-isolated pipeline of turn hooks invoked around routing, planning, and commit.
 * Failures inside any hook are logged and ignored so core chat never breaks.
 */
export class TurnHookPipeline {
  private readonly hooks: TurnHook[] = [];

  register(hook: TurnHook): void {
    const idx = this.hooks.findIndex((existing) => existing.id === hook.id);
    if (idx >= 0) this.hooks[idx] = hook;
    else this.hooks.push(hook);
  }

  unregister(id: string): boolean {
    const idx = this.hooks.findIndex((existing) => existing.id === id);
    if (idx < 0) return false;
    this.hooks.splice(idx, 1);
    return true;
  }

  list(): readonly string[] {
    return this.hooks.map((hook) => hook.id);
  }

  async runBeforeRoute(ctx: TurnHookContext): Promise<BeforeRouteDecision> {
    const merged: BeforeRouteDecision = {};
    for (const hook of this.hooks) {
      if (!hook.beforeRoute) continue;
      try {
        const res = await hook.beforeRoute(ctx);
        if (!res) continue;
        if (res.offeredTools) {
          merged.offeredTools = [...res.offeredTools];
          ctx.offeredTools = [...res.offeredTools];
        }
        if (res.shortCircuitReply !== undefined) {
          merged.shortCircuitReply = res.shortCircuitReply;
          break;
        }
      } catch (error) {
        console.warn(`[turnHooks] ${hook.id}.beforeRoute failed:`, error);
      }
    }
    return merged;
  }

  async runAfterPlan(ctx: TurnHookContext): Promise<AfterPlanDecision> {
    const merged: AfterPlanDecision = {};
    for (const hook of this.hooks) {
      if (!hook.afterPlan) continue;
      try {
        const res = await hook.afterPlan(ctx);
        if (!res) continue;
        if (typeof res.requireManualReview === "boolean" && merged.requireManualReview !== true) {
          merged.requireManualReview = res.requireManualReview;
        }
        if (res.consensusVerdict) merged.consensusVerdict = res.consensusVerdict;
        if (typeof res.guardedReplyText === "string") {
          merged.guardedReplyText = res.guardedReplyText;
          ctx.replyText = res.guardedReplyText;
        }
        if (typeof res.cautionNotice === "string" && res.cautionNotice.length > 0) {
          merged.cautionNotice = res.cautionNotice;
        }
        if (res.outcomeHonesty) {
          merged.outcomeHonesty = res.outcomeHonesty;
          ctx.outcomeHonesty = res.outcomeHonesty;
        }
        if (res.characterStateFrame) {
          merged.characterStateFrame = res.characterStateFrame;
          ctx.characterStateFrame = res.characterStateFrame;
        }
      } catch (error) {
        console.warn(`[turnHooks] ${hook.id}.afterPlan failed:`, error);
      }
    }
    return merged;
  }

  async runBeforeCommit(ctx: TurnHookContext): Promise<void> {
    for (const hook of this.hooks) {
      if (!hook.beforeCommit) continue;
      try {
        await hook.beforeCommit(ctx);
      } catch (error) {
        console.warn(`[turnHooks] ${hook.id}.beforeCommit failed:`, error);
      }
    }
  }
}

function parseArgsObject(ctx: TurnHookContext): Record<string, unknown> {
  const explicit = ctx.flags.lastToolArgs;
  if (explicit && typeof explicit === "object" && !Array.isArray(explicit)) {
    return explicit as Record<string, unknown>;
  }
  const raw = ctx.flags.lastToolInput;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall back to empty args when traced input was truncated or non-JSON.
    }
  }
  return {};
}

/** Read-only `sound` actions permitted through `createSemanticCacheHook` (P4-1). */
export const READ_ONLY_SEMANTIC_CACHE_SOUND_ACTIONS: ReadonlySet<string> = new Set([
  "get_volume",
  "now_playing",
]);

/**
 * Strictly restricts `createSemanticCacheHook` to deterministic read-only tools:
 * `ship_status` (no args) and read-only `sound` queries (`get_volume`, `now_playing`).
 * Mutating actions (`mute`, `pause`, `set_volume`, `windows`, `reminders`, `agenda`,
 * `weather`, `run_command`, `mcp:*`) are always refused.
 */
export function isDeterministicReadOnlyCacheDispatch(
  tool: string,
  args: Record<string, unknown>,
): boolean {
  if (tool === TOOLS.shipStatus) {
    return Object.keys(args).length === 0;
  }
  if (tool === TOOLS.sound) {
    const action = typeof args["action"] === "string" ? args["action"] : "";
    return (
      READ_ONLY_SEMANTIC_CACHE_SOUND_ACTIONS.has(action) &&
      Object.keys(args).every((k) => k === "action")
    );
  }
  return false;
}

export interface SemanticCacheHookOptions {
  antiCheatGuard?: { isVirtualHidLocked(): boolean } | null;
  sequenceGuard?: ToolSequenceGuard | null;
  sequenceSession?: string;
  policyContext?: () => PolicyContext;
}

/**
 * Feature-flagged seam for `SemanticCommandCache`: strictly locked to deterministic
 * read-only tools (`ship_status`, `sound` `get_volume` / `now_playing`) with full
 * taint, hands-off, away, dry-run, `AntiCheatBoundaryGuard`, and `ToolSequenceGuard`
 * enforcement. In `Brain`, hits always route through `guarded()` and `ActionLog`.
 */
export function createSemanticCacheHook(
  cache: SemanticCommandCache,
  isEnabled: () => boolean,
  resolveCachedReply?: (
    hit: SemanticCacheLookupResult,
    ctx: TurnHookContext,
  ) => Promise<string | null> | string | null,
  options: SemanticCacheHookOptions = {},
): TurnHook {
  const resolveAntiCheatGuard = (
    ctx: TurnHookContext,
  ): { isVirtualHidLocked(): boolean } | null => {
    if (options.antiCheatGuard) return options.antiCheatGuard;
    const candidate = ctx.flags.antiCheatGuard;
    if (
      candidate &&
      typeof candidate === "object" &&
      typeof (candidate as { isVirtualHidLocked?: unknown }).isVirtualHidLocked === "function"
    ) {
      return candidate as { isVirtualHidLocked(): boolean };
    }
    return null;
  };

  return {
    id: "semantic-cache",
    async beforeRoute(ctx) {
      if (!isEnabled() || ctx.isEvent) return;
      const antiCheatGuard = resolveAntiCheatGuard(ctx);
      const sequenceGuard =
        options.sequenceGuard ??
        (ctx.flags.sequenceGuard instanceof Object
          ? (ctx.flags.sequenceGuard as ToolSequenceGuard)
          : null);
      const sequenceSession =
        options.sequenceSession ??
        (typeof ctx.flags.sequenceSession === "string" ? ctx.flags.sequenceSession : undefined);
      const policyContext =
        options.policyContext?.() ??
        (ctx.flags.policyContext && typeof ctx.flags.policyContext === "object"
          ? (ctx.flags.policyContext as PolicyContext)
          : undefined);

      const lookup = await cache.lookup(ctx.userText, {
        readOutsideText: ctx.readOutsideText,
        visualTaint: ctx.flags.visualTaint === true,
        handsOff: ctx.handsOff,
        away: ctx.away,
        dryRun: ctx.flags.dryRun === true,
        antiCheatLocked: ctx.flags.antiCheatLocked === true,
        antiCheatGuard,
        sequenceGuard,
        sequenceSession,
        policyContext,
      });

      if (lookup.hit && (!lookup.tool || !isDeterministicReadOnlyCacheDispatch(lookup.tool, lookup.args ?? {}))) {
        ctx.cachedHit = { hit: false, reason: "miss" };
        return;
      }

      ctx.cachedHit = lookup;
      if (!lookup.hit || !resolveCachedReply) return;
      const reply = await resolveCachedReply(lookup, ctx);
      if (typeof reply === "string" && reply.length > 0) {
        return { shortCircuitReply: reply };
      }
    },
    async beforeCommit(ctx) {
      const antiCheatGuard = resolveAntiCheatGuard(ctx);
      if (
        !isEnabled() ||
        ctx.isEvent ||
        ctx.falseClaim ||
        ctx.readOutsideText ||
        ctx.handsOff ||
        ctx.away ||
        ctx.flags.visualTaint === true ||
        ctx.flags.dryRun === true ||
        ctx.flags.antiCheatLocked === true ||
        antiCheatGuard?.isVirtualHidLocked() === true
      ) {
        return;
      }
      if (ctx.usedTools.length !== 1) return;
      if (ctx.tracedCalls !== undefined) {
        if (ctx.tracedCalls.length !== 1 || ctx.tracedCalls[0]?.outcome !== "done") return;
      }
      const tool = ctx.usedTools[0];
      if (!tool) return;
      const args = parseArgsObject(ctx);
      if (!isDeterministicReadOnlyCacheDispatch(tool, args)) return;
      await cache.record(ctx.userText, tool, args);
    },
  };
}

/**
 * Feature-flagged seam for self-consistency plan consensus (`evaluatePlanConsensus`):
 * checks multi-sample agreement in `afterPlan` and marks disagreement for manual review.
 */
export function createPlanConsensusHook(
  isEnabled: () => boolean,
  generateCandidates: (
    ctx: TurnHookContext,
  ) => Promise<readonly PlanCandidate[] | null> | readonly PlanCandidate[] | null,
  minAgreement = 1.0,
): TurnHook {
  return {
    id: "plan-consensus",
    async afterPlan(ctx) {
      if (!isEnabled() || ctx.isEvent || ctx.falseClaim) return;
      const candidates = await generateCandidates(ctx);
      if (!candidates) return;
      const verdict = evaluatePlanConsensus(candidates, minAgreement);
      ctx.consensusVerdict = verdict;
      ctx.flags.consensusRequireManualReview = verdict.requireManualReview;
      return {
        requireManualReview: verdict.requireManualReview,
        consensusVerdict: verdict,
      };
    },
  };
}

export interface OutcomeHonestyHookOptions {
  /** Optional feature toggle; enabled by default so drafted-vs-sent honesty is always active. */
  isEnabled?: () => boolean;
  /** Optional authoritative character state machine to transition from real turn outcomes. */
  characterStateMachine?: CharacterStateMachine;
  /** Optional live mood channel to receive the resulting `CharacterStateFrame`. */
  moodChannel?: MoodStateChannel;
  /** Optional structured telemetry sink notified whenever `outcomeMismatchGuarded` fires. */
  onTelemetry?: (event: OutcomeMismatchTelemetryEvent) => void;
  /** Optional clock override for deterministic tests. */
  now?: () => string;
}

/**
 * Post-processes a turn's reply against its real `OutcomeLedger` (derived from `ctx.outcomeLedger`
 * or `ctx.tracedCalls`), enforcing strict `"I drafted it"` vs `"I sent it"` speech honesty and
 * driving optional `CharacterStateMachine` / `MoodStateChannel` state transitions.
 *
 * Never mutates the default system prompt; returns a pure no-op when no tool outcomes exist.
 */
export function applyTurnOutcomeHonesty(
  ctx: Pick<
    TurnHookContext,
    | "replyText"
    | "falseClaim"
    | "tracedCalls"
    | "outcomeLedger"
    | "outcomeHonesty"
    | "characterStateFrame"
    | "flags"
  >,
  options: Omit<OutcomeHonestyHookOptions, "isEnabled"> = {},
): AfterPlanDecision {
  const ledger =
    ctx.outcomeLedger ??
    (ctx.tracedCalls && ctx.tracedCalls.length > 0
      ? OutcomeLedger.fromTracedCalls(ctx.tracedCalls, options.now?.())
      : new OutcomeLedger());

  ctx.outcomeLedger = ledger;
  let receipts: readonly VerifiedToolReceipt[] | undefined;
  const honesty = enforceOutcomeSpeechHonesty(ctx.replyText, ledger, {
    backed: (clause) => backedByItsWords(clause, (receipts ??= buildToolReceiptsFromCalls(ctx.tracedCalls ?? []))),
    now: options.now,
    onTelemetry: options.onTelemetry,
  });
  ctx.outcomeHonesty = honesty;
  ctx.flags.outcomeMismatchGuarded = honesty.guarded;
  ctx.flags.outcomeRecommendedState = honesty.recommendedState;
  const directive = outcomePromptDirective(ledger);
  if (directive.length > 0) {
    ctx.flags.outcomePromptDirective = directive;
  }
  if (honesty.telemetry) {
    ctx.flags.outcomeMismatchTelemetry = honesty.telemetry;
  }
  if (honesty.guarded) {
    ctx.replyText = honesty.replyText;
    ctx.falseClaim = true;
  }

  let frame: CharacterStateFrame | undefined;
  if (options.characterStateMachine) {
    frame = options.characterStateMachine.dispatch({
      type: "turn_completed",
      ledger,
      replyText: honesty.replyText,
    });
    ctx.characterStateFrame = frame;
    options.moodChannel?.applyCharacterState(frame);
  }

  return {
    ...(honesty.guarded ? { guardedReplyText: honesty.replyText } : {}),
    ...(honesty.cautionNotice ? { cautionNotice: honesty.cautionNotice } : {}),
    outcomeHonesty: honesty,
    ...(frame ? { characterStateFrame: frame } : {}),
  };
}

/**
 * Turn hook wiring `OutcomeLedger` + `enforceOutcomeSpeechHonesty` into `TurnHookPipeline.afterPlan`
 * so drafted-only vs verified-sent speech honesty is enforced on real turns without altering the
 * default Astra Navi system prompt.
 */
export function createOutcomeHonestyHook(options: OutcomeHonestyHookOptions = {}): TurnHook {
  const isEnabled = options.isEnabled ?? (() => true);
  return {
    id: "outcome-honesty",
    afterPlan(ctx) {
      if (!isEnabled()) return;
      return applyTurnOutcomeHonesty(ctx, options);
    },
  };
}

export interface SkillEvolutionTurnHookOptions {
  isEnabled: () => boolean;
  onDistilled?: (result: DistillObservationResult, ctx: TurnHookContext) => void;
  now?: () => Date;
}

function parseFlatTracedArgs(rawInput: string): Record<string, string | number | boolean> {
  try {
    const parsed = JSON.parse(rawInput) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Post-turn runtime hook wiring `Brain` / `TurnHookPipeline.beforeCommit` into
 * `PostMissionSkillDistiller` (H2.1a `SkillWeaver`/`Alita`).
 *
 * Strictly enforces SA-4 MINJA zero-taint isolation: any turn with `readOutsideText`,
 * `visualTaint`, `audioTaint`, `vaultRagTaint`, `contextPulseTaint`, `handsOff`, `away`,
 * `falseClaim`, or `dryRun` is immediately discarded before reaching the distiller.
 */
export function createSkillEvolutionTurnHook(
  distiller: PostMissionSkillDistiller,
  options: SkillEvolutionTurnHookOptions,
): TurnHook {
  return {
    id: "skill-evolution-distiller",
    async beforeCommit(ctx) {
      if (
        !options.isEnabled() ||
        ctx.isEvent ||
        ctx.falseClaim ||
        ctx.readOutsideText ||
        ctx.handsOff ||
        ctx.away ||
        ctx.flags.visualTaint === true ||
        ctx.flags.audioTaint === true ||
        ctx.flags.vaultRagTaint === true ||
        ctx.flags.contextPulseTaint === true ||
        ctx.flags.dryRun === true
      ) {
        return;
      }
      const calls = ctx.tracedCalls;
      if (!calls || calls.length === 0) return;
      if (!calls.every((c) => c.outcome === "done")) return;
      const steps = buildObservedStepsFromToolCalls(
        calls.map((c) => ({
          tool: c.tool,
          args: parseFlatTracedArgs(c.input),
          ok: c.outcome === "done",
          outputSample: c.result.slice(0, 200),
        })),
      );
      const taskKey =
        typeof ctx.flags.skillTaskKey === "string" && ctx.flags.skillTaskKey.trim()
          ? ctx.flags.skillTaskKey.trim()
          : ctx.userText.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 64) ||
            "turn_workflow";
      const result = await distiller.observeTrajectory(
        {
          taskKey,
          title: ctx.userText.trim().slice(0, 120) || "Compiled turn workflow",
          steps,
          at: (options.now?.() ?? new Date()).toISOString(),
          readOutsideText: false,
          provenanceClass: "owner_direct",
          ...(typeof ctx.flags.turnId === "string" ? { sourceTurnId: ctx.flags.turnId } : {}),
        },
        {
          readOutsideText: false,
          provenanceClass: "owner_direct",
        },
      );
      ctx.flags.skillDistillationResult = result;
      options.onDistilled?.(result, ctx);
    },
  };
}

export interface ConformalCalibrationTurnHookOptions {
  calibrationStore: ConformalCalibrationStore;
  modelTier?: ConformalModelTier | (() => ConformalModelTier);
  strictVerifiedMode?: boolean | (() => boolean);
  isEnabled?: () => boolean;
  streamingOptions?: StreamingEntropyOptions;
  /** Optional KV-cached alternative completion sampler invoked ONLY when Tier-1 entropy spikes. */
  sampleAlternative?: (ctx: TurnHookContext, sampleIndex: number) => Promise<string>;
  /** Local embedder for semantic similarity kernel inside Tier-2 KLE. */
  embedder?: Embedder | null;
  /** Optional custom `llama.cpp` hidden-state / Lookback Lens loopback probe client (or per-turn getter). */
  probeClient?:
    | LlamaHiddenStateProbeClient
    | null
    | (() => LlamaHiddenStateProbeClient | null | undefined);
  /** Callback notified with the calibration decision per evaluated turn. */
  onDecision?: (decision: ConformalAbstentionDecision, profile: ConformalCalibrationProfile) => void;
}

/**
 * H2.2 Turn hook wiring Tier-1 streaming `n_probs` span entropy, Tier-2 conditional KV-cached
 * Kernel Language Entropy (KLE), optional custom `llama.cpp` hidden-state / Lookback Lens probe
 * telemetry (with graceful stock fallback), and the Cherian Conformal Abstention Gate into
 * `TurnHookPipeline.beforeCommit`.
 */
export function createConformalCalibrationTurnHook(
  options: ConformalCalibrationTurnHookOptions,
): TurnHook {
  const isEnabled = options.isEnabled ?? (() => true);
  return {
    id: "conformal-kle-calibration",
    async beforeCommit(ctx) {
      if (!isEnabled() || ctx.isEvent) return;
      const rawLogprobs = ctx.flags.tokenLogprobs;
      const tokenLogprobs = Array.isArray(rawLogprobs)
        ? (rawLogprobs as TokenLogprobEntry[])
        : [];
      const inlineTelemetry = ctx.flags.hiddenStateTelemetry;
      if (tokenLogprobs.length === 0 && inlineTelemetry === undefined) {
        return;
      }

      const tier =
        typeof options.modelTier === "function"
          ? options.modelTier()
          : (options.modelTier ?? "default");
      const strict =
        typeof options.strictVerifiedMode === "function"
          ? options.strictVerifiedMode()
          : options.strictVerifiedMode === true;
      const profile = options.calibrationStore.getProfile(tier);

      // Tier 1: ~0 ms streaming span entropy over primary generation logprobs
      const tier1 =
        tokenLogprobs.length > 0
          ? computeStreamingSpanEntropy(tokenLogprobs, options.streamingOptions)
          : null;
      ctx.flags.tier1EntropyReport = tier1;

      // Tier 2: conditional KV-cached KLE ONLY when Tier-1 entropy spikes
      let kleResult = null;
      if (tier1 && tier1.shouldEscalateToKle && options.sampleAlternative) {
        const sampler = options.sampleAlternative;
        const kleRun = await runConditionalKleSampling({
          primaryReply: ctx.replyText,
          tier1,
          embedder: options.embedder,
          sampleAlternative: (idx) => sampler(ctx, idx),
        });
        kleResult = kleRun.kle;
        ctx.flags.tier2KleResult = kleResult;
      }

      // Optional custom llama.cpp hidden-state / Lookback Lens probe (graceful stock fallback)
      let probeUncertainty: number | null = null;
      const activeProbeClient =
        typeof options.probeClient === "function" ? options.probeClient() : options.probeClient;
      if (activeProbeClient) {
        const probeEval = await activeProbeClient.evaluate({
          tokenLogprobs,
          kle: kleResult,
          inlineTelemetry,
        });
        ctx.flags.hiddenStateProbeEval = probeEval;
        if (probeEval.mode === "patched_hidden_state") {
          probeUncertainty = probeEval.uncertainty;
        }
      }

      const decision = evaluateConformalAbstention({
        replyText: ctx.replyText,
        profile,
        tier1,
        kle: kleResult,
        probeUncertainty,
        strictVerifiedMode: strict,
      });
      ctx.flags.conformalDecision = decision;
      options.onDecision?.(decision, profile);

      if (decision.action === "abstain" && decision.guardedReply) {
        ctx.replyText = decision.guardedReply;
        ctx.falseClaim = true;
      } else if (decision.action === "hedge" && decision.guardedReply) {
        ctx.replyText = decision.guardedReply;
      }
    },
  };
}
