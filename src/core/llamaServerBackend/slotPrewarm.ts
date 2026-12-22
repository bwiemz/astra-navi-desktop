import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { splitStaticSystemPrefix } from "../contextFolding.ts";
import {
  CHAT_SLOT_ID,
  DEFAULT_ACTIVE_TURN_DRAIN_MS,
  DEFAULT_MID_CHAT_YIELD_GRACE_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
  DEFAULT_YIELD_COOLDOWN_MS,
  FIRST_PERSON_WORDS,
  type ManagedLlamaYieldOptions,
  type ManagedLlamaYieldResult,
  type PostChatCompletionOptions,
  type RunningConnection,
  type Slot0PrewarmResult,
  type Slot0PrewarmSpec,
  type WordLogitBias,
} from "./types.ts";
import { redactToken } from "./wireAndThinking.ts";

export const DEFAULT_SLOT0_PREWARM_TIMEOUT_MS = 15_000;

export interface Slot0PrewarmHost {
  isEffectiveHandsOff(): boolean;
  isGpuBusy(): boolean;
  getActiveTurns(): number;
  getLastPrewarmedPrefixFingerprint(): string | null;
  setLastPrewarmedPrefixFingerprint(fingerprint: string | null): void;
  postChatCompletion(
    conn: RunningConnection,
    baseBody: Record<string, unknown>,
    signal?: AbortSignal,
    acceptHeader?: string,
    requestOpts?: PostChatCompletionOptions,
  ): Promise<Response>;
  resolveWordLogitBias(
    conn: RunningConnection,
    words: readonly WordLogitBias[],
    signal?: AbortSignal,
  ): Promise<Record<string, number>>;
}

/**
 * Computes a deterministic 16-hex SHA-256 fingerprint over the loaded model identity,
 * static system prefix, and canonical core tool schemas so identical prefixes are never
 * re-prewarmed unnecessarily.
 */
export function computeSlot0PrewarmFingerprint(input: {
  readonly modelPath: string;
  readonly modelId: string;
  readonly systemPrompt: string;
  readonly tools?: readonly unknown[];
}): string {
  const staticSystem = splitStaticSystemPrefix(input.systemPrompt, {
    includeDailyLines: false,
  }).staticPrefix;
  const payload = JSON.stringify({
    model: input.modelPath || input.modelId,
    systemPrompt: staticSystem,
    tools: input.tools ?? [],
  });
  return createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 16);
}

/**
 * Builds the 1-token RAM-only `/v1/chat/completions` payload that warms slot 0's KV cache
 * with the immutable static system prompt + canonical core tool schemas (strictly excluding
 * volatile sub-day lines so Turn 1 hits warm KV cache immediately).
 */
export function buildSlot0PrewarmPayload(input: {
  readonly modelId: string;
  readonly systemPrompt: string;
  readonly tools?: readonly unknown[];
}): { readonly payload: Record<string, unknown>; readonly staticSystemPrompt: string } {
  const staticSystemPrompt = splitStaticSystemPrefix(input.systemPrompt, {
    includeDailyLines: false,
  }).staticPrefix;
  const tools = input.tools ?? [];
  const payload: Record<string, unknown> = {
    model: input.modelId,
    messages: [
      { role: "system", content: staticSystemPrompt },
      { role: "user", content: "." },
    ],
    ...(tools.length > 0 ? { tools } : {}),
    max_tokens: 1,
    temperature: 0,
    stream: false,
  };
  return { payload, staticSystemPrompt };
}

/**
 * Warms slot 0's KV prefix AND pre-populates the per-model `FIRST_PERSON_WORDS` `/tokenize`
 * cache concurrently in RAM only (zero disk writes, zero plaintext leaks).
 *
 * Strictly skipped when Hands-Off / privacy lock is active, when a game holds the GPU, or
 * when a real chat turn is already active, and aborts cleanly if preempted by an incoming turn.
 */
export async function executeSlot0PrefixPrewarm(
  host: Slot0PrewarmHost,
  conn: RunningConnection,
  spec: Slot0PrewarmSpec | null | undefined,
  options: {
    readonly signal?: AbortSignal;
    readonly force?: boolean;
    readonly warmTokenize?: boolean;
    readonly timeoutMs?: number;
  } = {},
): Promise<Slot0PrewarmResult> {
  const startedAt = performance.now();
  const elapsed = (): number => Math.max(0, Math.round(performance.now() - startedAt));

  if (host.isEffectiveHandsOff()) {
    return { warmed: false, skippedReason: "hands-off", elapsedMs: elapsed() };
  }
  if (host.isGpuBusy()) {
    return { warmed: false, skippedReason: "gpu-busy", elapsedMs: elapsed() };
  }
  if (host.getActiveTurns() > 0) {
    return { warmed: false, skippedReason: "active-turn", elapsedMs: elapsed() };
  }
  if (options.signal?.aborted) {
    return { warmed: false, skippedReason: "aborted", elapsedMs: elapsed() };
  }
  if (!spec || !spec.systemPrompt.trim()) {
    return { warmed: false, skippedReason: "empty-prompt", elapsedMs: elapsed() };
  }

  const tools = spec.tools ?? [];
  const { payload, staticSystemPrompt } = buildSlot0PrewarmPayload({
    modelId: spec.modelId?.trim() || conn.modelId,
    systemPrompt: spec.systemPrompt,
    tools,
  });
  if (!staticSystemPrompt.trim()) {
    return { warmed: false, skippedReason: "empty-prompt", elapsedMs: elapsed() };
  }

  const fingerprint = computeSlot0PrewarmFingerprint({
    modelPath: conn.modelPath,
    modelId: conn.modelId,
    systemPrompt: staticSystemPrompt,
    tools,
  });
  if (options.force !== true && host.getLastPrewarmedPrefixFingerprint() === fingerprint) {
    return {
      warmed: true,
      skippedReason: "already-warm",
      prefixFingerprint: fingerprint,
      tokenizeWarmed: false,
      elapsedMs: elapsed(),
    };
  }

  const timeoutSignal = AbortSignal.timeout(
    Math.max(500, Math.trunc(options.timeoutMs ?? DEFAULT_SLOT0_PREWARM_TIMEOUT_MS)),
  );
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  const shouldWarmTokenize = options.warmTokenize !== false;
  let tokenizeWarmed = false;
  const tokenizeTask = shouldWarmTokenize
    ? host
        .resolveWordLogitBias(conn, FIRST_PERSON_WORDS, combinedSignal)
        .then((biasMap) => {
          tokenizeWarmed = Object.keys(biasMap).length > 0;
        })
        .catch(() => undefined)
    : Promise.resolve();

  try {
    const [res] = await Promise.all([
      host.postChatCompletion(conn, payload, combinedSignal, "application/json", {
        enableThinking: false,
        slotId: CHAT_SLOT_ID,
        cachePrompt: true,
      }),
      tokenizeTask,
    ]);
    await res.text().catch(() => "");
    if (combinedSignal.aborted || host.isEffectiveHandsOff()) {
      return { warmed: false, skippedReason: "aborted", elapsedMs: elapsed() };
    }
    host.setLastPrewarmedPrefixFingerprint(fingerprint);
    return {
      warmed: true,
      prefixFingerprint: fingerprint,
      tokenizeWarmed,
      elapsedMs: elapsed(),
    };
  } catch {
    if (combinedSignal.aborted) {
      return { warmed: false, skippedReason: "aborted", elapsedMs: elapsed() };
    }
    return { warmed: false, skippedReason: "error", elapsedMs: elapsed() };
  }
}

export async function waitForManagedLlamaHealth(input: {
  fetchImpl: typeof fetch;
  baseUrl: string;
  apiKey: string;
  startupTimeoutMs?: number;
  getSpawnError: () => Error | null;
  getStderrTail: () => string;
  isActiveChild: () => boolean;
  isDisposed: () => boolean;
  signal?: AbortSignal;
}): Promise<void> {
  const deadline =
    Date.now() + Math.max(500, input.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
  const headers: Record<string, string> = { Authorization: `Bearer ${input.apiKey}` };
  while (Date.now() < deadline) {
    if (input.isDisposed() || input.signal?.aborted) {
      throw new Error("Managed llama-server startup aborted.");
    }
    const spawnErr = input.getSpawnError();
    if (spawnErr) {
      throw new Error(`Failed to spawn llama-server: ${spawnErr.message}`);
    }
    if (!input.isActiveChild()) {
      const tail = input.getStderrTail().slice(-300).trim();
      throw new Error(
        `Managed llama-server exited before becoming ready.${tail ? ` (${tail})` : ""}`,
      );
    }
    try {
      const res = await input.fetchImpl(`${input.baseUrl}/health`, {
        headers,
        signal: AbortSignal.timeout(1_500),
      });
      if (res.ok) return;
    } catch {
      // Still booting.
    }
    await new Promise((resolveTick) => setTimeout(resolveTick, 100));
  }
  throw new Error("Timed out waiting for managed loopback llama-server /health.");
}

export async function executeManagedLlamaAotWarmup(input: {
  fetchImpl: typeof fetch;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  signal?: AbortSignal;
}): Promise<{ executed: boolean; elapsedMs: number; error: string | null }> {
  const startedPerf = performance.now();
  try {
    const timeoutSig = AbortSignal.timeout(15_000);
    const reqSignal = input.signal ? AbortSignal.any([input.signal, timeoutSig]) : timeoutSig;
    const res = await input.fetchImpl(`${input.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${input.apiKey}`,
      },
      body: JSON.stringify({
        model: input.modelId,
        messages: [{ role: "user", content: "." }],
        max_tokens: 1,
        temperature: 0,
        stream: false,
        cache_prompt: true,
        slot_id: 0,
        chat_template_kwargs: { enable_thinking: false },
      }),
      signal: reqSignal,
    });
    await res.text().catch(() => "");
    const elapsedMs = Number((performance.now() - startedPerf).toFixed(2));
    return res.ok
      ? { executed: true, elapsedMs, error: null }
      : { executed: false, elapsedMs, error: `AOT warmup HTTP ${res.status}` };
  } catch (err) {
    return {
      executed: false,
      elapsedMs: Number((performance.now() - startedPerf).toFixed(2)),
      error: redactToken(err instanceof Error ? err.message : String(err), input.apiKey),
    };
  }
}

export interface ManagedLlamaYieldGpuHost {
  now: () => number;
  hasChild: () => boolean;
  getActiveTurns: () => number;
  getLastYieldAtMs: () => number;
  setLastYieldAtMs: (ms: number) => void;
  getLastChatTurnEndedAtMs: () => number;
  isGpuBusy: () => boolean;
  defaultActiveTurnDrainMs?: number;
  defaultYieldCooldownMs?: number;
  defaultMidChatYieldGraceMs?: number;
  clearDeferredYieldTimer: () => void;
  waitForActiveTurnsDrain: (timeoutMs: number) => Promise<boolean>;
  scheduleDeferredYield: (delayMs: number, options?: ManagedLlamaYieldOptions) => void;
  stop: () => Promise<void>;
}

export async function executeManagedLlamaYieldGpu(
  host: ManagedLlamaYieldGpuHost,
  options?: ManagedLlamaYieldOptions,
): Promise<ManagedLlamaYieldResult> {
  if (options?.force === true) {
    host.clearDeferredYieldTimer();
    const wasRunning = host.hasChild();
    await host.stop();
    if (wasRunning) {
      host.setLastYieldAtMs(host.now());
    }
    return {
      yielded: wasRunning,
      deferred: false,
      drainedActiveTurns: false,
      reason: options.reason ?? "forced",
    };
  }

  let drainedActiveTurns = false;
  if (host.getActiveTurns() > 0) {
    const drainTimeout =
      options?.drainTimeoutMs ??
      host.defaultActiveTurnDrainMs ??
      DEFAULT_ACTIVE_TURN_DRAIN_MS;
    const drained = await host.waitForActiveTurnsDrain(drainTimeout);
    if (!drained && host.getActiveTurns() > 0) {
      const retryAfterMs = Math.max(500, Math.min(Math.max(500, drainTimeout), 5_000));
      host.scheduleDeferredYield(retryAfterMs, options);
      return {
        yielded: false,
        deferred: true,
        drainedActiveTurns: false,
        retryAfterMs,
        reason: "active-turn-in-progress",
      };
    }
    drainedActiveTurns = true;
  }

  const isGameWatchMode =
    options?.respectMidChatGrace === true ||
    options?.reason === "game-watch" ||
    (options?.respectMidChatGrace !== false && host.isGpuBusy());

  if (isGameWatchMode) {
    const nowMs = host.now();
    const cooldownMs = Math.max(
      0,
      Math.trunc(options?.cooldownMs ?? host.defaultYieldCooldownMs ?? DEFAULT_YIELD_COOLDOWN_MS),
    );
    if (cooldownMs > 0 && host.getLastYieldAtMs() > 0) {
      const elapsed = nowMs - host.getLastYieldAtMs();
      if (elapsed < cooldownMs) {
        const retryAfterMs = Math.max(1, cooldownMs - elapsed);
        host.scheduleDeferredYield(retryAfterMs, options);
        return {
          yielded: false,
          deferred: true,
          drainedActiveTurns,
          retryAfterMs,
          reason: "cooldown",
        };
      }
    }

    const graceMs = Math.max(
      0,
      Math.trunc(
        options?.graceMs ?? host.defaultMidChatYieldGraceMs ?? DEFAULT_MID_CHAT_YIELD_GRACE_MS,
      ),
    );
    if (graceMs > 0 && host.getLastChatTurnEndedAtMs() > 0) {
      const elapsedSinceChat = nowMs - host.getLastChatTurnEndedAtMs();
      if (elapsedSinceChat < graceMs) {
        const retryAfterMs = Math.max(1, graceMs - elapsedSinceChat);
        host.scheduleDeferredYield(retryAfterMs, options);
        return {
          yielded: false,
          deferred: true,
          drainedActiveTurns,
          retryAfterMs,
          reason: "mid-chat-grace",
        };
      }
    }
  }

  if (!host.hasChild()) {
    return {
      yielded: false,
      deferred: false,
      drainedActiveTurns,
      reason: "not-running",
    };
  }

  host.clearDeferredYieldTimer();
  await host.stop();
  host.setLastYieldAtMs(host.now());
  return {
    yielded: true,
    deferred: false,
    drainedActiveTurns,
    reason: options?.reason ?? "yielded",
  };
}

/**
 * Coordinates a shared startup promise across multiple concurrent callers so one caller
 * aborting its `AbortSignal` cancels only that caller — aborting the underlying startup
 * only when every waiting caller has cancelled (or when `abortAll()` is invoked on dispose).
 */
export class SharedBootCoordinator<T> {
  readonly controller = new AbortController();
  private waiters = 0;
  private settled = false;

  readonly promise: Promise<T>;

  constructor(start: (bootSignal: AbortSignal) => Promise<T>) {
    this.promise = start(this.controller.signal).finally(() => {
      this.settled = true;
    });
    // Suppress unhandled rejection if all callers individually cancelled before settlement.
    this.promise.catch(() => undefined);
  }

  wait(callerSignal?: AbortSignal, cancelMessage = "Managed llama-server startup cancelled."): Promise<T> {
    if (callerSignal?.aborted) {
      return Promise.reject(new Error(cancelMessage));
    }
    this.waiters += 1;
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const cleanup = (): void => {
        if (done) return;
        done = true;
        callerSignal?.removeEventListener("abort", onAbort);
        this.waiters = Math.max(0, this.waiters - 1);
      };
      const onAbort = (): void => {
        cleanup();
        reject(new Error(cancelMessage));
        if (!this.settled && this.waiters === 0) {
          this.controller.abort(new Error(cancelMessage));
        }
      };
      callerSignal?.addEventListener("abort", onAbort, { once: true });
      this.promise.then(
        (value) => {
          cleanup();
          resolve(value);
        },
        (err: unknown) => {
          cleanup();
          reject(err);
        },
      );
    });
  }

  abortAll(reason?: string): void {
    if (!this.settled && !this.controller.signal.aborted) {
      this.controller.abort(new Error(reason ?? "Managed llama-server startup cancelled."));
    }
  }
}
