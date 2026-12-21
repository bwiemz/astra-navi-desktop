import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { splitStaticSystemPrefix } from "../contextFolding.ts";
import {
  CHAT_SLOT_ID,
  FIRST_PERSON_WORDS,
  type PostChatCompletionOptions,
  type RunningConnection,
  type Slot0PrewarmResult,
  type Slot0PrewarmSpec,
  type WordLogitBias,
} from "./types.ts";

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
