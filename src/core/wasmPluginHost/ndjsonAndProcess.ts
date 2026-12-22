import {
  MAX_IN_FLIGHT_HOSTCALLS,
  MAX_NDJSON_DEPTH,
  MAX_NDJSON_LINE_BYTES,
  MAX_QUEUED_HOSTCALLS,
} from "./constants.ts";
import type {
  BoundedNdjsonParseResult,
  TrackedWasmProcess,
  WasmProcessAbortResult,
} from "./types.ts";

/**
 * Iterative O(n) JSON nesting depth validator executed BEFORE `JSON.parse()` so deeply nested
 * JSON bombs (e.g. 32+ or 100k nested brackets/braces) are rejected without stack recursion.
 */
export function measureJsonNestingDepth(
  input: string,
  maxDepth: number = MAX_NDJSON_DEPTH,
): { ok: true; peakDepth: number } | { ok: false; exceededDepth: number } {
  let inString = false;
  let escaped = false;
  let depth = 0;
  let peakDepth = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === 0x5c /* \\ */) {
        escaped = true;
      } else if (ch === 0x22 /* " */) {
        inString = false;
      }
      continue;
    }
    if (ch === 0x22 /* " */) {
      inString = true;
    } else if (ch === 0x7b /* { */ || ch === 0x5b /* [ */) {
      depth += 1;
      if (depth > peakDepth) peakDepth = depth;
      if (depth > maxDepth) {
        return { ok: false, exceededDepth: depth };
      }
    } else if (ch === 0x7d /* } */ || ch === 0x5d /* ] */) {
      if (depth > 0) depth -= 1;
    }
  }
  return { ok: true, peakDepth };
}

export function parseBoundedNdjsonFrame(
  rawLine: string,
  limits: { maxDepth?: number; maxLineBytes?: number } = {},
): BoundedNdjsonParseResult {
  const maxLineBytes = limits.maxLineBytes ?? MAX_NDJSON_LINE_BYTES;
  const maxDepth = limits.maxDepth ?? MAX_NDJSON_DEPTH;
  if (Buffer.byteLength(rawLine, "utf8") > maxLineBytes) {
    return {
      ok: false,
      reason: "line_too_large",
      error: `Plugin NDJSON frame exceeded maximum line size (${maxLineBytes} bytes).`,
    };
  }
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith("{")) {
    return { ok: false, reason: "not_object" };
  }
  const depthCheck = measureJsonNestingDepth(trimmed, maxDepth);
  if (!depthCheck.ok) {
    return {
      ok: false,
      reason: "depth_exceeded",
      error: `Plugin NDJSON frame exceeded maximum nesting depth (${maxDepth}).`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "not_object" };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

/**
 * Bounded concurrency semaphore capping simultaneous in-flight async hostcalls per WASM run
 * (`MAX_IN_FLIGHT_HOSTCALLS = 8`) while queueing bounded bursts cleanly.
 */
export class HostcallConcurrencySemaphore {
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;
  private active = 0;
  private peak = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(
    maxConcurrent: number = MAX_IN_FLIGHT_HOSTCALLS,
    maxQueued: number = MAX_QUEUED_HOSTCALLS,
  ) {
    this.maxConcurrent = Math.max(1, Math.trunc(maxConcurrent));
    this.maxQueued = Math.max(this.maxConcurrent, Math.trunc(maxQueued));
  }

  get currentActive(): number {
    return this.active;
  }

  get peakInFlight(): number {
    return this.peak;
  }

  get queuedCount(): number {
    return this.waiters.length;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      if (this.waiters.length >= this.maxQueued) {
        throw new Error(`WASM hostcall queue limit exceeded (${this.maxQueued} pending calls).`);
      }
      await new Promise<void>((resolvePermit) => {
        this.waiters.push(resolvePermit);
      });
    }
    this.active += 1;
    if (this.active > this.peak) this.peak = this.active;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

export class WasmActiveProcessRegistry {
  private readonly active = new Map<string, TrackedWasmProcess>();

  get size(): number {
    return this.active.size;
  }

  list(): ReadonlyArray<Omit<TrackedWasmProcess, "abort">> {
    return [...this.active.values()].map(({ abort: _abort, ...meta }) => {
      void _abort;
      return meta;
    });
  }

  register(entry: TrackedWasmProcess): () => void {
    this.active.set(entry.runId, entry);
    return () => {
      this.active.delete(entry.runId);
    };
  }

  private async abortMatching(
    predicate: (entry: TrackedWasmProcess) => boolean,
    reason: string,
  ): Promise<WasmProcessAbortResult> {
    const startMs = Date.now();
    const matches = [...this.active.values()].filter(predicate);
    const pluginIds = [...new Set(matches.map((m) => m.pluginId))];
    if (matches.length === 0) {
      return { matched: 0, killed: 0, elapsedMs: Date.now() - startMs, pluginIds: [] };
    }
    let killed = 0;
    await Promise.allSettled(
      matches.map(async (entry) => {
        try {
          await entry.abort(reason);
          killed += 1;
        } finally {
          this.active.delete(entry.runId);
        }
      }),
    );
    return {
      matched: matches.length,
      killed,
      elapsedMs: Date.now() - startMs,
      pluginIds,
    };
  }

  async abortByPublisherKey(
    identifier: string | { keyId?: string; fingerprintSha256?: string },
    reason = "Publisher key was revoked.",
  ): Promise<WasmProcessAbortResult> {
    const keyId =
      typeof identifier === "string"
        ? identifier.trim()
        : (identifier.keyId?.trim() ?? "");
    const fingerprint =
      typeof identifier === "string"
        ? identifier.trim().toLowerCase()
        : (identifier.fingerprintSha256?.trim().toLowerCase() ?? "");
    if (!keyId && !fingerprint) {
      return { matched: 0, killed: 0, elapsedMs: 0, pluginIds: [] };
    }
    return this.abortMatching((entry) => {
      if (keyId && entry.publisherKeyId === keyId) return true;
      if (
        fingerprint &&
        entry.publisherFingerprintSha256 &&
        entry.publisherFingerprintSha256.toLowerCase() === fingerprint
      ) {
        return true;
      }
      return false;
    }, reason);
  }

  async abortByPluginId(
    pluginId: string,
    reason = "Plugin authorization was revoked.",
  ): Promise<WasmProcessAbortResult> {
    const clean = pluginId.trim();
    if (!clean) {
      return { matched: 0, killed: 0, elapsedMs: 0, pluginIds: [] };
    }
    return this.abortMatching((entry) => entry.pluginId === clean, reason);
  }

  async abortAll(reason = "WASM plugin host shutting down."): Promise<WasmProcessAbortResult> {
    return this.abortMatching(() => true, reason);
  }
}

/** Process-wide fallback registry for standalone `executeWasmPlugin()` / `PluginSandbox` callers. */
export const defaultWasmActiveProcessRegistry = new WasmActiveProcessRegistry();
