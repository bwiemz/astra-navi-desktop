import type { CostAuditInput, CostAuditLog } from "./costAudit.ts";
import type { TaskRoutingContext } from "./modelRouter.ts";
import {
  describeEffectiveInferenceLocality,
  describeInferenceLocality,
  offMachineConsentKey,
  type BeforeModelStepHook,
  type BeforeModelStepResult,
  type ChatSessionLike,
  type ChatSessionPromptOptions,
  type EffectiveInferenceLocality,
  type InferenceBackendConfig,
} from "./openaiBackend.ts";
import {
  adapterBaseUrl,
  isLocalOnlyLocality,
  type ProviderAdapter,
  type ProviderKind,
  type ProviderLocality,
} from "./providers/types.ts";

/**
 * The one gate every model call passes that can carry her data off this computer: a chat
 * turn, a summary the quarantined reader makes, a research worker's prompt, a side question
 * to an inference server, a session the router hands out. Off this machine it lets a call go
 * only with the user's consent for that model (the brain decides, as for a chat turn) and
 * writes the attempt to the cost log before the request leaves; every call it lets go, here
 * or not, gets an entry with its outcome, failures included.
 */

/** Where a model call goes, as the user is shown it and asked about it. */
export interface ModelCallTarget {
  /** The adapter that sends it; "openai" for an OpenAI-compatible inference server. */
  provider: ProviderKind;
  modelId: string;
  locality: ProviderLocality;
  /** As on the badge and in the consent question: consent names `offMachineConsentKey(view)`. */
  view: EffectiveInferenceLocality;
}

export type ModelCallPurpose = "turn" | "summary" | "worker" | "side-question" | "session";

export interface ModelCallRequest {
  taskId: string;
  purpose: ModelCallPurpose;
  target: ModelCallTarget;
  /** The kinds of data the call carries, for the cost log. */
  dataKinds: readonly string[];
  /**
   * The abort signal of the turn the call is made in, when it is made in one (a summary her
   * tool asks for). Only such a call is covered by consent given for that turn, or asked about.
   */
  signal?: AbortSignal;
}

export type ModelCallOutcome =
  | { ok: true; inputTokens?: number; outputTokens?: number; costUsd?: number; estimated?: boolean }
  | { ok: false; error: unknown; stopped?: boolean };

export interface ModelCallPermit {
  /** The consent key the call went out under; null for a call that stays on this computer. */
  readonly consentKey: string | null;
  /** Records how the call ended. Only the first outcome counts. */
  settle(outcome: ModelCallOutcome): void;
}

export interface ModelCallGate {
  /**
   * What every call made now carries for routing, beyond its own content: the session's
   * local-only lock, and for a call made inside a turn that turn's data (and "local-only"
   * when the turn itself stays on this computer).
   */
  routingContext(call: { taskId: string; signal?: AbortSignal }): TaskRoutingContext;
  /**
   * Lets a call go: off this machine only with consent, and recorded before it leaves.
   * Throws `OffMachineRefusedError` (after recording the call as blocked) when it may not go.
   */
  open(call: ModelCallRequest): Promise<ModelCallPermit>;
}

/** Nothing was sent: there was no consent for the model, or nothing could record the call. */
export class OffMachineRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OffMachineRefusedError";
  }
}

/** The refusal of a component that was given no gate: it sends nothing off this computer. */
export function noGateRefusal(target: ModelCallTarget): OffMachineRefusedError {
  return new OffMachineRefusedError(
    `Nothing was sent to ${target.view.provider} (${target.view.host ?? target.view.scope}): no consent gate is attached, so no call leaves this computer.`,
  );
}

/** "Off-machine inference consent required for openai (api.openai.com)." */
export function consentRequiredMessage(view: {
  provider: string;
  scope: string;
  host?: string | null;
}): string {
  return `Off-machine inference consent required for ${view.provider} (${view.host ?? view.scope}).`;
}

/**
 * How a call that was sent ended without an answer, told without its content: an HTTP
 * status, a network error's code, "stopped". Error messages can quote what was sent or a
 * server's reply, so they are never kept.
 */
export function describeCallFailure(error: unknown, stopped = false): string {
  const name = error instanceof Error ? error.name : "";
  if (stopped || name === "AbortError") return "stopped";
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const status = /\bHTTP (\d{3})\b/.exec(message);
  if (status?.[1]) return `HTTP ${status[1]}`;
  const code = errorCode(error);
  if (code) return `network error (${code})`;
  if (error instanceof TypeError && /fetch failed|network/i.test(message)) return "network error";
  return `failed (${/^[A-Za-z]{1,40}$/.test(name) ? name : "error"})`;
}

function errorCode(error: unknown): string | null {
  for (const candidate of [error, (error as { cause?: unknown } | null)?.cause]) {
    const code = (candidate as { code?: unknown } | null)?.code;
    if (typeof code === "string" && /^E[A-Z0-9_]{1,40}$/.test(code)) return code;
  }
  return null;
}

const LOCAL_INFERENCE: InferenceBackendConfig = {
  provider: "local",
  preset: "ollama",
  baseUrl: "",
  model: "",
  apiKey: "",
};

/** The target of a call `adapter` sends, described by the address it really sends to. */
export function adapterCallTarget(adapter: ProviderAdapter, modelId: string): ModelCallTarget {
  return describeCallTarget({
    provider: adapter.id,
    modelId,
    locality: adapter.locality,
    baseUrl: adapterBaseUrl(adapter, modelId),
  });
}

/** A call's target from where it goes; `baseUrl` is the address the request is sent to. */
export function describeCallTarget(route: {
  provider: ProviderKind;
  modelId: string;
  locality: ProviderLocality;
  baseUrl?: string | undefined;
}): ModelCallTarget {
  const { provider, modelId, locality, baseUrl } = route;
  return {
    provider,
    modelId,
    locality,
    view: describeEffectiveInferenceLocality({
      inference: LOCAL_INFERENCE,
      activeRoute: { provider, modelId, locality, ...(baseUrl ? { baseUrl } : {}) },
    }),
  };
}

/** The target of a call to the OpenAI-compatible inference server chosen in Settings. */
export function serverCallTarget(inference: InferenceBackendConfig): ModelCallTarget {
  const view = describeInferenceLocality(inference);
  return {
    provider: "openai",
    modelId: inference.model.trim() || "unknown",
    locality: view.scope,
    view,
  };
}

/** Writes the attempt of an off-machine call; returns its sequence number. Throws if it cannot. */
export function recordModelCallAttempt(
  audit: CostAuditLog,
  call: {
    taskId: string;
    purpose: string;
    provider: ProviderKind;
    modelId: string;
    locality: ProviderLocality;
    host: string | null;
    consent: string;
    dataKinds: readonly string[];
  },
): number {
  return audit.record({
    taskId: call.taskId,
    kind: "model_call_attempt",
    provider: call.provider,
    modelId: call.modelId,
    locality: call.locality,
    sourceKind: call.purpose,
    seenSummary: `${call.purpose}: sending to ${call.host ?? call.locality}; ${call.consent}`,
    disclosedDataKinds: [...call.dataKinds],
    disclosedTargets: [`${call.provider}:${call.modelId}`],
    estimatedTokens: true,
  }).seq;
}

export interface ModelCallGateDeps {
  /**
   * The consent decision for a model off this machine (the brain's, the one chat turns use).
   * Resolves with how consent was given ("this session", "this message", ...); throws when
   * there is none.
   */
  consent(
    view: EffectiveInferenceLocality,
    call: { signal?: AbortSignal; purpose: ModelCallPurpose },
  ): Promise<string>;
  routingContext(call: { taskId: string; signal?: AbortSignal }): TaskRoutingContext;
  /** The cost log; with none, nothing is let off this machine. */
  audit(): CostAuditLog | null;
}

export function createModelCallGate(deps: ModelCallGateDeps): ModelCallGate {
  return {
    routingContext: (call) => deps.routingContext(call),
    open: async (call) => {
      const { target, taskId, purpose } = call;
      const audit = deps.audit();
      const base = {
        taskId,
        provider: target.provider,
        modelId: target.modelId,
        locality: target.locality,
        sourceKind: purpose,
      };
      const named = `${target.provider}:${target.modelId}`;
      if (isLocalOnlyLocality(target.locality)) {
        return settledBy(audit, (outcome) =>
          outcomeEntry(base, outcome, purpose, [...call.dataKinds], named, null),
        );
      }
      const key = offMachineConsentKey(target.view);
      let consent: string;
      try {
        if (!audit) {
          throw new OffMachineRefusedError(
            `${consentRequiredMessage(target.view)} The cost log is not open, so nothing is sent.`,
          );
        }
        consent = `consent ${key} (${await deps.consent(target.view, { signal: call.signal, purpose })})`;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        try {
          audit?.record({
            ...base,
            kind: "model_call_blocked",
            seenSummary: `${purpose}: blocked, nothing sent (${reason})`,
            estimatedTokens: true,
          });
        } catch (recordError) {
          console.warn("[gate] could not record a blocked call in the cost log:", recordError);
        }
        throw error instanceof OffMachineRefusedError ? error : new OffMachineRefusedError(reason);
      }
      // Written before the request leaves; if it cannot be written, the request does not leave.
      const seq = recordModelCallAttempt(audit, {
        ...base,
        purpose,
        host: target.view.host,
        consent,
        dataKinds: call.dataKinds,
      });
      const permit = settledBy(audit, (outcome) =>
        outcomeEntry(
          base,
          outcome,
          purpose,
          [...call.dataKinds],
          named,
          `${consent} (attempt #${seq})`,
        ),
      );
      return { consentKey: key, settle: permit.settle };
    },
  };
}

function settledBy(
  audit: CostAuditLog | null,
  entry: (outcome: ModelCallOutcome) => CostAuditInput,
): ModelCallPermit {
  let settled = false;
  return {
    consentKey: null,
    settle: (outcome) => {
      if (settled) return;
      settled = true;
      if (!audit) return;
      try {
        audit.record(entry(outcome));
      } catch (error) {
        console.warn("[gate] could not record a model call's outcome in the cost log:", error);
      }
    },
  };
}

function outcomeEntry(
  base: Pick<CostAuditInput, "taskId" | "provider" | "modelId" | "locality" | "sourceKind">,
  outcome: ModelCallOutcome,
  purpose: ModelCallPurpose,
  dataKinds: string[],
  named: string,
  note: string | null,
): CostAuditInput {
  if (!outcome.ok) {
    return {
      ...base,
      kind: "model_call_aborted",
      seenSummary: `${purpose}: sent, then ${describeCallFailure(outcome.error, outcome.stopped === true)}${note ? `; ${note}` : ""}`,
      disclosedDataKinds: dataKinds,
      disclosedTargets: [named],
      estimatedTokens: true,
    };
  }
  return {
    ...base,
    kind: "model_call",
    seenSummary: note ? `${purpose}; ${note}` : purpose,
    disclosedDataKinds: dataKinds,
    disclosedTargets: [named],
    inputTokens: outcome.inputTokens ?? 0,
    outputTokens: outcome.outputTokens ?? 0,
    estimatedTokens: outcome.estimated !== false,
    ...(outcome.costUsd !== undefined ? { explicitCostUsd: outcome.costUsd } : {}),
  };
}

/**
 * A session whose requests go to `target`, each model step let through `gate` first (the
 * sessions that send off this machine call `beforeModelStep` before every request: the
 * brain's consent per model relies on the same hook). The step before is settled when the
 * next one starts, the last when the prompt ends. With `trustCallerHook`, a caller that
 * brings its own `beforeModelStep` is taken to be the brain's turn, which asks the same
 * consent per step and keeps its own record: its prompts go through untouched. With no gate,
 * a session on this computer runs unrecorded and one off it is refused.
 */
export function gateSessionSteps(
  session: ChatSessionLike,
  gate: () => ModelCallGate | undefined,
  call: Omit<ModelCallRequest, "signal">,
  options: {
    usage?: () => { input: number; output: number } | null;
    trustCallerHook?: boolean;
  } = {},
): ChatSessionLike {
  const { usage } = options;
  const run = async <T>(
    callerHook: BeforeModelStepHook | undefined,
    signal: AbortSignal | undefined,
    go: (hook: BeforeModelStepHook | undefined) => Promise<T>,
  ): Promise<T> => {
    if (callerHook && options.trustCallerHook === true) return go(callerHook);
    const leaves = !isLocalOnlyLocality(call.target.locality);
    if (!gate() && !leaves) return go(callerHook);
    let open: ModelCallPermit | null = null;
    let usedBefore = usage?.() ?? null;
    const settleOpen = (outcome: ModelCallOutcome): void => {
      if (!open) return;
      const usedNow = usage?.() ?? null;
      const tokens =
        outcome.ok && usedBefore && usedNow
          ? {
              inputTokens: Math.max(0, usedNow.input - usedBefore.input),
              outputTokens: Math.max(0, usedNow.output - usedBefore.output),
            }
          : {};
      open.settle(outcome.ok ? { ...outcome, ...tokens } : outcome);
      open = null;
      usedBefore = usedNow;
    };
    const hook: BeforeModelStepHook = async (ctx): Promise<BeforeModelStepResult | undefined> => {
      settleOpen({ ok: true });
      const current = gate();
      if (!current) throw noGateRefusal(call.target);
      open = await current.open({ ...call, ...(signal ? { signal } : {}) });
      return callerHook ? ((await callerHook(ctx)) ?? undefined) : undefined;
    };
    try {
      const result = await go(hook);
      settleOpen({ ok: true });
      return result;
    } catch (error) {
      settleOpen({ ok: false, error, stopped: signal?.aborted === true });
      throw error;
    }
  };
  return {
    getChatHistory: () => session.getChatHistory(),
    setChatHistory: (items) => session.setChatHistory(items),
    dispose: () => session.dispose(),
    ...(session.meter ? { meter: () => session.meter?.() ?? null } : {}),
    ...(session.readAhead
      ? { readAhead: async (signal, tools) => (await session.readAhead?.(signal, tools)) ?? false }
      : {}),
    ...(session.startOfNext ? { startOfNext: (tools) => session.startOfNext?.(tools) ?? null } : {}),
    ...(session.thinkingLeadsPrompt
      ? { thinkingLeadsPrompt: () => session.thinkingLeadsPrompt?.() ?? false }
      : {}),
    prompt: (text: string, options: ChatSessionPromptOptions = {}) =>
      run(options.beforeModelStep, options.signal, (hook) =>
        session.prompt(text, { ...options, ...(hook ? { beforeModelStep: hook } : {}) }),
      ),
    decide: (spec, extra) =>
      run(extra?.beforeModelStep, extra?.signal, (hook) =>
        session.decide(spec, { ...extra, ...(hook ? { beforeModelStep: hook } : {}) }),
      ),
  };
}
