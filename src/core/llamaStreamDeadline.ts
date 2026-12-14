/**
 * How long one streamed chat request to the managed llama-server may run (group decision G25).
 *
 * A single 60 s limit on the whole request cut every first turn of a brain running on the processor
 * alone: her ~8k-token first request takes 51 s to read on a quiet 9800X3D and 109 s under load
 * (measured 2026-12-14, Qwen3.5 4B, card hidden), and nothing at all is written until it is read.
 * So the limit follows what the server reports instead. Asked with `return_progress`, llama-server
 * sends a `prompt_progress` chunk as soon as it starts reading and one per batch of up to 2,048
 * tokens after that. Batches took 7.6-15.0 s on the quiet machine and 17.5-34.4 s under load, and
 * they grow up to 2x within one prompt as the context fills.
 *
 * - **First sign of life** (the response, a progress chunk or a token): within `firstSignMs`, so a
 *   dead or hung server still fails as soon as it did before.
 * - **While reading:** each progress chunk moves the limit to now + the larger of `quietMs` and
 *   `slowBatchFactor` x the slowest rate seen so far x the next batch's size. Until a batch has
 *   been timed, `assumedTokensPerSecond` stands in for the rate.
 * - **While writing:** each token moves it to now + `quietMs`.
 * - **Firm end:** `firmEndMs` after the request began, whatever the progress.
 *
 * Two errors, both saying "timed out", so anything that reads a timeout still reads one:
 * `BrainStalledError` when nothing came within the allowance, and `BrainTooSlowError` when the
 * firm end was reached while the server was still making progress. Restarting a server that is
 * only slow changes nothing, and self-repair tells the two apart by name, or by how the message
 * begins once it has crossed a process boundary (`BRAIN_TOO_SLOW_PREFIX`).
 */

/** What a `prompt_progress` chunk says, as the backend passes it on. */
export interface PromptReadProgress {
  /** Tokens in the request. */
  total: number;
  /** Of those, how many were already in the server's cache, so were not read again. */
  cached: number;
  /** How many have been dealt with so far, the cached ones included. */
  processed: number;
  /** How long this request's reading has taken so far, in ms. */
  elapsedMs: number;
}

export interface StreamLimits {
  /** Longest wait for the first sign of life from the server. */
  firstSignMs: number;
  /** Least allowance after any sign of life, and the whole allowance between tokens. */
  quietMs: number;
  /** The request ends here whatever the progress. */
  firmEndMs: number;
  /** How many times the slowest rate seen so far the next batch is allowed. */
  slowBatchFactor: number;
  /** The rate assumed until a batch has been timed. */
  assumedTokensPerSecond: number;
  /** The most tokens llama-server reads between two progress chunks (its default batch). */
  batchTokens: number;
  /** Batches smaller than this are too short to time. */
  minTimedBatchTokens: number;
}

export const DEFAULT_STREAM_LIMITS: Readonly<StreamLimits> = Object.freeze({
  firstSignMs: 60_000,
  quietMs: 60_000,
  // An 8k-token read at about 13 tok/s: 6x slower than the 9800X3D under load.
  firmEndMs: 600_000,
  // Batches grew up to 2x within one prompt as the context filled; twice that again for a machine
  // busy with something else.
  slowBatchFactor: 4,
  // About 7x slower than the slowest rate measured; with 2,048-token batches, 205 s.
  assumedTokensPerSecond: 10,
  batchTokens: 2_048,
  minTimedBatchTokens: 64,
});

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * A chunk's `prompt_progress` report (`{ total, cache, processed, time_ms }`), or null when the
 * chunk has none or it is malformed. Only its counts are kept: nothing the server wrote can reach
 * her words, the status line or a log through it. A report without `time_ms` is timed from
 * `readStartedAt`, when this step's first report arrived.
 */
export function readPromptProgress(
  raw: unknown,
  readStartedAt: number | null,
  now: number,
): PromptReadProgress | null {
  if (typeof raw !== "object" || raw === null) return null;
  const report = raw as Record<string, unknown>;
  const total = count(report["total"]);
  const processed = count(report["processed"]);
  if (total === null || total === 0 || processed === null) return null;
  const elapsedMs =
    count(report["time_ms"]) ?? (readStartedAt === null ? 0 : Math.max(0, now - readStartedAt));
  return {
    total,
    cached: Math.min(count(report["cache"]) ?? 0, total),
    processed: Math.min(processed, total),
    elapsedMs,
  };
}

/** How a too-slow brain's message begins, for whoever only has the message. */
export const BRAIN_TOO_SLOW_PREFIX = "Her brain reads too slowly on this processor";

/** Nothing came from the server within the allowance. */
export class BrainStalledError extends Error {
  override readonly name = "BrainStalledError";
  /** A plain timeout, as Node's own sockets report one. */
  readonly code = "ETIMEDOUT";
}

/** The firm end was reached while the server was still making progress. */
export class BrainTooSlowError extends Error {
  override readonly name = "BrainTooSlowError";
}

type Phase = "waiting" | "responded" | "reading" | "writing";

function seconds(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1_000));
  return s >= 120 && s % 60 === 0 ? `${s / 60} minutes` : `${s} seconds`;
}

/**
 * The limit for one streamed request. Feed it what the server sends; its `signal` aborts the
 * request, with a `BrainStalledError` or `BrainTooSlowError` as the reason, when the limit passes.
 * Call `dispose` when the request is over, however it ended.
 */
export class StreamDeadline {
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly limits: StreamLimits;
  private readonly now: () => number;
  private readonly firmEndAt: number;
  private phase: Phase = "waiting";
  /** When the limit passes, before the firm end is applied. */
  private uncappedAt: number;
  private allowanceMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private armedFor = Number.POSITIVE_INFINITY;
  private lastProgress: { processed: number; at: number } | null = null;
  /** The slowest timed rate so far, in ms per token. */
  private slowestMsPerToken: number | null = null;
  private disposed = false;

  constructor(limits: Partial<StreamLimits> = {}, now: () => number = Date.now) {
    this.limits = { ...DEFAULT_STREAM_LIMITS, ...limits };
    this.now = now;
    this.signal = this.controller.signal;
    const start = now();
    this.firmEndAt = start + this.limits.firmEndMs;
    this.allowanceMs = this.limits.firstSignMs;
    this.uncappedAt = start + this.limits.firstSignMs;
    this.arm();
  }

  /** The server answered the request (its response headers arrived). */
  responded(): void {
    if (this.phase === "waiting") this.phase = "responded";
    this.extend(this.limits.quietMs);
  }

  /** A `prompt_progress` chunk arrived. */
  promptProgress(progress: Pick<PromptReadProgress, "total" | "cached" | "processed">): void {
    const at = this.now();
    const { processed, total, cached } = progress;
    const previous = this.lastProgress;
    if (previous !== null) {
      // Tokens found in the cache cost no reading time, so they never count toward a batch.
      const tokens = processed - Math.max(previous.processed, cached);
      if (tokens >= this.limits.minTimedBatchTokens) {
        const msPerToken = (at - previous.at) / tokens;
        this.slowestMsPerToken = Math.max(this.slowestMsPerToken ?? 0, msPerToken);
      }
    }
    if (previous === null || processed !== previous.processed) {
      this.lastProgress = { processed, at };
    }
    this.phase = "reading";
    const nextBatch = Math.min(this.limits.batchTokens, Math.max(0, total - processed));
    const batchMs =
      this.slowestMsPerToken === null
        ? (nextBatch / this.limits.assumedTokensPerSecond) * 1_000
        : this.limits.slowBatchFactor * this.slowestMsPerToken * nextBatch;
    this.extend(Math.max(this.limits.quietMs, batchMs));
  }

  /** A token arrived: reply text, thinking, a tool call's words, or the reply's own framing. */
  token(): void {
    this.phase = "writing";
    this.extend(this.limits.quietMs);
  }

  dispose(): void {
    this.disposed = true;
    this.disarm();
  }

  private extend(allowanceMs: number): void {
    if (this.disposed || this.signal.aborted) return;
    this.allowanceMs = allowanceMs;
    this.uncappedAt = this.now() + allowanceMs;
    // A timer that fires later than the new limit is moved forward; one that fires earlier
    // looks again when it fires.
    if (Math.min(this.uncappedAt, this.firmEndAt) < this.armedFor) this.arm();
  }

  private arm(): void {
    this.disarm();
    const at = Math.min(this.uncappedAt, this.firmEndAt);
    this.armedFor = at;
    this.timer = setTimeout(() => this.check(), Math.max(0, at - this.now()));
    // A pending limit never keeps the process alive on its own.
    (this.timer as { unref?: () => void }).unref?.();
  }

  private disarm(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.armedFor = Number.POSITIVE_INFINITY;
  }

  private check(): void {
    this.timer = null;
    this.armedFor = Number.POSITIVE_INFINITY;
    if (this.disposed || this.signal.aborted) return;
    const at = Math.min(this.uncappedAt, this.firmEndAt);
    if (this.now() < at) {
      this.arm();
      return;
    }
    this.controller.abort(this.error());
  }

  private error(): Error {
    if (this.uncappedAt > this.firmEndAt) {
      return new BrainTooSlowError(
        `${BRAIN_TOO_SLOW_PREFIX} to answer within ${seconds(this.limits.firmEndMs)}, so the request timed out.`,
      );
    }
    const quiet = seconds(this.allowanceMs);
    switch (this.phase) {
      case "waiting":
        return new BrainStalledError(
          `Her brain didn't respond: the llama-server sent nothing for ${quiet}, so the request timed out.`,
        );
      case "responded":
        return new BrainStalledError(
          `Her brain didn't respond: the llama-server answered, then sent nothing for ${quiet}, so the request timed out.`,
        );
      case "reading":
        return new BrainStalledError(
          `Her brain stopped while reading the request: no progress for ${quiet}, so the request timed out.`,
        );
      case "writing":
        return new BrainStalledError(
          `Her brain stopped partway through its reply: nothing new for ${quiet}, so the request timed out.`,
        );
    }
  }
}
