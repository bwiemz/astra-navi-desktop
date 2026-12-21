import {
  DEFAULT_EXECUTION_ENGINE_PROFILE,
  isExecutionEngineProfileId,
  type ExecutionEngineController,
  type ExecutionEngineProfileId,
  type ExecutionEngineRuntimeTelemetry,
} from "../executionEngineProfile.ts";
import type { ManagedLlamaServerStatus } from "../llamaServerBackend/types.ts";
import {
  buildActionShortlistGrammar,
  buildDefaultLumineActionVocabulary,
  shortlistActions,
  type SecondThoughtCandidate,
  type SecondThoughtController,
  type SpeculationSandbox,
} from "../lumineSecondThought.ts";
import type { BrainTurnRuntime, TurnRunContext } from "./brainTurnRuntime.ts";
import type { BrainDeps } from "./brainTypes.ts";

let cachedActionVocab: readonly string[] | null = null;

function actionVocab(): readonly string[] {
  cachedActionVocab ??= buildDefaultLumineActionVocabulary();
  return cachedActionVocab;
}

export function resolveBrainExecutionEngineController(
  deps: Pick<BrainDeps, "executionEngine">,
): ExecutionEngineController | null {
  if (!deps.executionEngine) return null;
  try {
    return typeof deps.executionEngine === "function"
      ? deps.executionEngine()
      : deps.executionEngine;
  } catch {
    return null;
  }
}

export interface BrainExecutionEngineState {
  readonly requestedProfile: ExecutionEngineProfileId;
  readonly activeProfile: ExecutionEngineProfileId;
  readonly fallbackOccurred: boolean;
  readonly fallbackCode: string | null;
  readonly fallbackReason: string | null;
  readonly controller: ExecutionEngineController | null;
  readonly secondThought: SecondThoughtController | null;
  readonly actionShortlistActive: boolean;
}

export function resolveBrainExecutionEngineState(
  deps: Pick<BrainDeps, "config" | "executionEngine">,
): BrainExecutionEngineState {
  const controller = resolveBrainExecutionEngineController(deps);
  if (controller) {
    const res = controller.resolve();
    const activeProfile = res.active;
    return {
      requestedProfile: res.requested,
      activeProfile,
      fallbackOccurred: res.fallbackOccurred,
      fallbackCode: res.fallbackCode,
      fallbackReason: res.fallbackReason,
      controller,
      secondThought: controller.secondThought,
      actionShortlistActive: activeProfile === "lumine2-streaming",
    };
  }
  const raw = deps.config.value.inference.executionEngineProfile;
  const requestedProfile = isExecutionEngineProfileId(raw) ? raw : DEFAULT_EXECUTION_ENGINE_PROFILE;
  const activeProfile: ExecutionEngineProfileId =
    requestedProfile === "lumine2-streaming" ? "lumine2-streaming" : DEFAULT_EXECUTION_ENGINE_PROFILE;
  const fallbackOccurred = activeProfile !== requestedProfile;
  return {
    requestedProfile,
    activeProfile,
    fallbackOccurred,
    fallbackCode:
      fallbackOccurred && requestedProfile === "block-diffusion-optin"
        ? "NO_MAINLINE_SERVER_SUPPORT"
        : fallbackOccurred && requestedProfile === "mamba3-mimo-optin"
          ? "MAMBA3_KERNEL_UNAVAILABLE"
          : fallbackOccurred && requestedProfile === "titans-shadow-optin"
            ? "TITANS_KERNEL_UNAVAILABLE"
            : fallbackOccurred && requestedProfile === "huginn-looped-optin"
              ? "HUGINN_KERNEL_UNAVAILABLE"
              : null,
    fallbackReason: fallbackOccurred
      ? `Fell back to speculative-ar-default: ${requestedProfile} is not active on this runtime.`
      : null,
    controller: null,
    secondThought: null,
    actionShortlistActive: activeProfile === "lumine2-streaming",
  };
}

/**
 * Checks for a verified read-only `SecondThoughtController` speculative hit on turn ingress
 * strictly when `lumine2-streaming` is active, vault is unlocked, Game Mode is off, and the
 * turn is untainted (`!ctx.cacheBypassActive`). Always `0` mutating side effects.
 */
export function tryConsumeBrainSecondThoughtHit(
  brain: BrainTurnRuntime,
  ctx: TurnRunContext,
): boolean {
  if (ctx.cacheBypassActive || ctx.message.event || ctx.message.correction) return false;
  const state = resolveBrainExecutionEngineState(brain.deps);
  if (state.activeProfile !== "lumine2-streaming" || !state.secondThought) return false;
  if (!state.secondThought.isEnabled()) return false;
  const committed = state.secondThought.commit(ctx.effectiveMessageText);
  if (!committed.hit || !committed.result) return false;
  brain.openReply();
  brain.moodStream.push(committed.result);
  brain.moodStream.flush();
  return true;
}

/** Schedules read-only idle-window speculation strictly when `lumine2-streaming` is active. */
export function scheduleBrainSecondThoughtSpeculation(
  deps: Pick<BrainDeps, "config" | "executionEngine">,
  input: {
    readonly idleMs: number;
    readonly candidates: readonly SecondThoughtCandidate[];
    readonly run: (candidate: SecondThoughtCandidate, sandbox: SpeculationSandbox) => Promise<string>;
  },
): { readonly started: number; readonly refused: string | null } {
  const state = resolveBrainExecutionEngineState(deps);
  if (state.activeProfile !== "lumine2-streaming") {
    return {
      started: 0,
      refused: `Active execution engine profile is "${state.activeProfile}" (requires "lumine2-streaming").`,
    };
  }
  if (!state.secondThought) {
    return { started: 0, refused: "No ExecutionEngineController attached." };
  }
  return state.secondThought.speculate(input);
}

/** Builds a Lumine 2 4K action-vocabulary shortlist + trie GBNF grammar for the active query. */
export function buildBrainLumineActionShortlist(
  deps: Pick<BrainDeps, "config" | "executionEngine">,
  query: string,
  k = 48,
): {
  readonly active: boolean;
  readonly actions: readonly string[];
  readonly grammar: string | null;
} {
  const state = resolveBrainExecutionEngineState(deps);
  if (state.activeProfile !== "lumine2-streaming") {
    return { active: false, actions: [], grammar: null };
  }
  const actions = shortlistActions(actionVocab(), query, k);
  return {
    active: true,
    actions,
    grammar: buildActionShortlistGrammar(actions),
  };
}

/** Builds live runtime execution-engine telemetry for Settings UI & RPC status views. */
export function buildExecutionEngineRuntimeTelemetry(params: {
  readonly controller: ExecutionEngineController;
  readonly managedServerStatus: ManagedLlamaServerStatus | null;
}): ExecutionEngineRuntimeTelemetry {
  const resolved = params.controller.resolve();
  const st = params.controller.secondThought.snapshot();
  const srv = params.managedServerStatus;
  const activeRuntimeProfile =
    srv?.running && srv.activeExecutionEngineProfile
      ? srv.activeExecutionEngineProfile
      : resolved.active;
  const requestedRuntimeProfile =
    srv?.running && srv.requestedExecutionEngineProfile
      ? srv.requestedExecutionEngineProfile
      : resolved.requested;
  const fallbackOccurred =
    srv?.running && typeof srv.executionEngineFallbackOccurred === "boolean"
      ? srv.executionEngineFallbackOccurred
      : resolved.fallbackOccurred;
  const fallbackCode =
    srv?.running && srv.executionEngineFallbackCode !== undefined
      ? srv.executionEngineFallbackCode
      : resolved.fallbackCode;
  const fallbackReason =
    srv?.running && srv.executionEngineFallbackReason !== undefined
      ? srv.executionEngineFallbackReason
      : resolved.fallbackReason;
  return {
    activeRuntimeProfile,
    requestedRuntimeProfile,
    fallbackOccurred,
    fallbackCode,
    fallbackReason,
    managedServerRunning: srv?.running === true,
    parallelSlots: srv?.parallelSlots ?? null,
    aotWarmupExecuted: srv?.aotWarmupExecuted === true,
    aotWarmupMs: srv?.aotWarmupMs ?? null,
    launchArgOverrides: srv?.executionEngineLaunchArgOverrides ?? [],
    secondThoughtHits: st.hits,
    secondThoughtMisses: st.misses,
    secondThoughtBlockedSideEffects: st.blockedSideEffects,
    secondThoughtCommittedSideEffects: 0,
    actionShortlistActive: activeRuntimeProfile === "lumine2-streaming",
  };
}
