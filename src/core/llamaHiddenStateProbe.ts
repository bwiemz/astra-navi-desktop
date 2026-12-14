import {
  computeStreamingSpanEntropy,
  fuseUncertaintyScore,
  type KernelLanguageEntropyResult,
} from "./conformalCalibration.ts";
import type { TokenLogprobEntry } from "./llamaServerBackend.ts";

/**
 * H2.2 Custom `llama.cpp` Hidden-State & Attention Probe Client (`SEPs` + `Lookback Lens`).
 *
 * Implements the exact structural contract of H1.2's `HiddenStateProbeAdapter` so it plugs
 * directly into `CpuSpanVerifier` / `runtimeTruth.ts` without cross-PR merge conflicts:
 * - When connected to a patched loopback `llama-server` launched with `--enable-hidden-state-probe`,
 *   queries `/v1/probe/hidden-state` (or consumes inline `astra_probe` response telemetry) to compute
 *   Semantic Entropy Probe (`SEP`, Kossen et al., ICML 2024) + Lookback Lens attention ratio
 *   (`Chuang et al., EMNLP 2024`) hallucination scores in a single pass (~0.1 ms extra latency).
 * - When connected to stock `llama-server` (HTTP 404/501 or endpoint disabled), degrades cleanly
 *   and silently to Tier-1 streaming `n_probs` span entropy + Tier-2 conditional KLE with zero errors.
 *
 * Security invariant: strictly loopback-only (`127.0.0.1`, `::1`, `localhost`). Never sends probe
 * requests or internal activation payloads off-machine.
 */

/** Structural interface identical to H1.2 `HiddenStateProbeAdapter` in `src/core/runtimeTruth.ts`. */
export interface HiddenStateProbeAdapterLike {
  readonly id: string;
  scoreUncertainty(input: {
    tokenLogprobs?: readonly { token: string; logprob: number }[];
    hiddenStateSummary?: readonly number[];
  }): { uncertainty: number; shouldAbstain: boolean };
}

export interface LlamaHiddenStateTelemetry {
  /** Schema version advertised by patched `llama-server`. */
  schemaVersion: 1;
  /** Penultimate-layer linear SEP probe projected logit / entropy score in `[0, 1]`. */
  sepEntropyScore: number;
  /** Mean Lookback Lens ratio `A_ctx / (A_ctx + A_gen)` in `[0, 1]` (lower => less context grounding). */
  lookbackRatio: number;
  /** Optional per-head lookback ratios (bounded to max 64 floats). */
  headLookbackRatios?: readonly number[];
  /** Optional compressed penultimate hidden-state summary vector (bounded to max 64 floats). */
  hiddenStateSummary?: readonly number[];
  /** Model identifier reported by the loopback server. */
  model?: string;
  /** Token generation slot id if applicable. */
  slotId?: number;
}

export interface HiddenStateProbeEvaluation {
  mode: "patched_hidden_state" | "stock_fallback";
  uncertainty: number;
  shouldAbstain: boolean;
  sepScore: number | null;
  lookbackHallucinationRisk: number | null;
  reason: string;
}

export interface LlamaHiddenStateProbeClientOptions {
  /** Loopback `llama-server` base URL (e.g. `http://127.0.0.1:11435`). */
  baseUrl?: string | null;
  /** Optional bearer/API key for loopback `llama-server`. */
  apiKey?: string | null;
  /** Abstention uncertainty threshold in `[0, 1]` (default: `0.55`). */
  abstentionThreshold?: number;
  /** Optional trained linear SEP weights applied to `hiddenStateSummary` (default: calibrated norm). */
  sepLinearWeights?: readonly number[];
  /** Optional SEP linear probe bias (default: `-0.5`). */
  sepBias?: number;
  /** Request timeout in ms (default: `1_500`). */
  timeoutMs?: number;
  /** Custom `fetch` implementation for deterministic testing. */
  fetchImpl?: typeof fetch;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_PROBE_FLOATS = 64;

/** Strictly verifies that a probe URL targets loopback (`127.0.0.1`, `::1`, or `localhost`) with no embedded credentials. */
export function isLoopbackProbeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function sigmoid(x: number): number {
  if (x >= 20) return 1;
  if (x <= -20) return 0;
  return 1 / (1 + Math.exp(-x));
}

/**
 * Scores a compressed penultimate hidden-state vector using a linear Semantic Entropy Probe
 * (`SEP`, Kossen et al., ICML 2024): `sigmoid(w . h + b)` when calibrated probe weights are
 * provided, or L2-normalized dispersion fallback when only raw summary floats are present.
 */
export function scoreHiddenStateSummarySep(
  summary: readonly number[],
  weights?: readonly number[],
  bias = -0.5,
): number {
  const bounded = summary.slice(0, MAX_PROBE_FLOATS).filter((n) => Number.isFinite(n));
  if (bounded.length === 0) return 0;

  if (weights && weights.length > 0) {
    const len = Math.min(bounded.length, weights.length);
    let dot = bias;
    for (let i = 0; i < len; i += 1) {
      dot += (bounded[i] ?? 0) * (weights[i] ?? 0);
    }
    return Number(clamp01(sigmoid(dot)).toFixed(4));
  }

  // Fallback linear projection over L2 energy & variance of the penultimate activation summary
  let mean = 0;
  for (const v of bounded) mean += v;
  mean /= bounded.length;
  let variance = 0;
  for (const v of bounded) {
    const d = v - mean;
    variance += d * d;
  }
  variance /= bounded.length;
  const std = Math.sqrt(variance);
  return Number(clamp01(sigmoid(std * 1.4 + bias)).toFixed(4));
}

/**
 * Converts a Lookback Lens attention ratio `L = A_ctx / (A_ctx + A_gen)` (Chuang et al.,
 * EMNLP 2024) into hallucination risk in `[0, 1]`. Low context lookback during grounded
 * generation signals contextual hallucination risk.
 */
export function scoreLookbackLensRisk(
  lookbackRatio: number,
  headRatios?: readonly number[],
): number {
  const baseRatio = clamp01(lookbackRatio);
  let effectiveRatio = baseRatio;
  if (headRatios && headRatios.length > 0) {
    const valid = headRatios.slice(0, MAX_PROBE_FLOATS).filter((n) => Number.isFinite(n)).map(clamp01);
    if (valid.length > 0) {
      const sorted = [...valid].sort((a, b) => a - b);
      // Bottom-quartile retrieval heads are the strongest Lookback Lens signal
      const q25 = sorted[Math.floor(sorted.length * 0.25)] ?? baseRatio;
      effectiveRatio = baseRatio * 0.65 + q25 * 0.35;
    }
  }
  // Low lookback (< 0.35) => high risk; high lookback (> 0.70) => low risk
  const risk = sigmoid((0.45 - effectiveRatio) * 6.0);
  return Number(clamp01(risk).toFixed(4));
}

/** Parses and validates untrusted JSON telemetry returned by the patched loopback probe endpoint. */
export function parseLlamaHiddenStateTelemetry(raw: unknown): LlamaHiddenStateTelemetry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const sep =
    typeof rec["sepEntropyScore"] === "number" && Number.isFinite(rec["sepEntropyScore"])
      ? clamp01(rec["sepEntropyScore"])
      : typeof rec["sep_entropy_score"] === "number" && Number.isFinite(rec["sep_entropy_score"])
        ? clamp01(rec["sep_entropy_score"])
        : null;
  const lookback =
    typeof rec["lookbackRatio"] === "number" && Number.isFinite(rec["lookbackRatio"])
      ? clamp01(rec["lookbackRatio"])
      : typeof rec["lookback_ratio"] === "number" && Number.isFinite(rec["lookback_ratio"])
        ? clamp01(rec["lookback_ratio"])
        : null;

  const rawHeads = rec["headLookbackRatios"] ?? rec["head_lookback_ratios"];
  const headLookbackRatios = Array.isArray(rawHeads)
    ? rawHeads
        .slice(0, MAX_PROBE_FLOATS)
        .filter((n): n is number => typeof n === "number" && Number.isFinite(n))
        .map(clamp01)
    : undefined;

  const rawSummary = rec["hiddenStateSummary"] ?? rec["hidden_state_summary"];
  const hiddenStateSummary = Array.isArray(rawSummary)
    ? rawSummary
        .slice(0, MAX_PROBE_FLOATS)
        .filter((n): n is number => typeof n === "number" && Number.isFinite(n))
    : undefined;

  if (sep === null && lookback === null && (!hiddenStateSummary || hiddenStateSummary.length === 0)) {
    return null;
  }

  return {
    schemaVersion: 1,
    sepEntropyScore: sep ?? (hiddenStateSummary ? scoreHiddenStateSummarySep(hiddenStateSummary) : 0.5),
    lookbackRatio: lookback ?? 0.5,
    ...(headLookbackRatios && headLookbackRatios.length > 0 ? { headLookbackRatios } : {}),
    ...(hiddenStateSummary && hiddenStateSummary.length > 0 ? { hiddenStateSummary } : {}),
    ...(typeof rec["model"] === "string" ? { model: rec["model"].slice(0, 128) } : {}),
    ...(typeof rec["slotId"] === "number" && Number.isInteger(rec["slotId"])
      ? { slotId: rec["slotId"] }
      : typeof rec["slot_id"] === "number" && Number.isInteger(rec["slot_id"])
        ? { slotId: rec["slot_id"] }
        : {}),
  };
}

/**
 * Loopback client for the custom `llama.cpp` hidden-state / Lookback Lens probe endpoint.
 * Implements `HiddenStateProbeAdapterLike` (drop-in compatible with H1.2 `HiddenStateProbeAdapter`)
 * and gracefully falls back to Tier-1 `n_probs` + Tier-2 KLE on stock `llama-server`.
 */
export class LlamaHiddenStateProbeClient implements HiddenStateProbeAdapterLike {
  readonly id = "llama-cpp-sep-lookback-probe";
  private readonly baseUrl: string | null;
  private readonly apiKey: string | null;
  private readonly abstentionThreshold: number;
  private readonly sepLinearWeights?: readonly number[];
  private readonly sepBias: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private endpointAvailable: boolean | null = null;

  constructor(options: LlamaHiddenStateProbeClientOptions = {}) {
    const rawUrl = options.baseUrl?.trim() || null;
    if (rawUrl && !isLoopbackProbeUrl(rawUrl)) {
      throw new Error(
        `LlamaHiddenStateProbeClient refuses non-loopback endpoint "${rawUrl}". Hidden-state probes are strictly loopback-only.`,
      );
    }
    this.baseUrl = rawUrl ? rawUrl.replace(/(?<!\/)\/+$/, "") : null;
    this.apiKey = options.apiKey?.trim() || null;
    this.abstentionThreshold = clamp01(options.abstentionThreshold ?? 0.55);
    this.sepLinearWeights = options.sepLinearWeights;
    this.sepBias = options.sepBias ?? -0.5;
    this.timeoutMs = Math.max(200, Math.min(10_000, options.timeoutMs ?? 1_500));
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Probes whether the loopback `llama-server` advertises `/v1/probe/hidden-state`. */
  async checkEndpointSupport(): Promise<{ supported: boolean; reason: string }> {
    if (!this.baseUrl) {
      this.endpointAvailable = false;
      return { supported: false, reason: "No loopback baseUrl configured; using stock n_probs + KLE fallback." };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/v1/probe/hidden-state`, {
        method: "GET",
        redirect: "error",
        headers: {
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        },
        signal: ctrl.signal,
      });
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        this.endpointAvailable = false;
        return {
          supported: false,
          reason: `Stock llama-server returned HTTP ${res.status} for /v1/probe/hidden-state; falling back to n_probs + KLE.`,
        };
      }
      if (!res.ok) {
        this.endpointAvailable = false;
        return {
          supported: false,
          reason: `Probe endpoint unavailable (HTTP ${res.status}); falling back to n_probs + KLE.`,
        };
      }
      this.endpointAvailable = true;
      return {
        supported: true,
        reason: "Patched llama-server hidden-state probe endpoint active on loopback.",
      };
    } catch {
      this.endpointAvailable = false;
      return {
        supported: false,
        reason: "Probe endpoint unreachable; falling back cleanly to stock n_probs + KLE.",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Fetches last-generation hidden-state & Lookback Lens telemetry from a patched loopback server. */
  async fetchLastGenerationProbe(options: { slotId?: number } = {}): Promise<LlamaHiddenStateTelemetry | null> {
    if (!this.baseUrl || this.endpointAvailable === false) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const qs = options.slotId !== undefined ? `?slot_id=${encodeURIComponent(String(options.slotId))}` : "";
      const res = await this.fetchImpl(`${this.baseUrl}/v1/probe/hidden-state${qs}`, {
        method: "GET",
        redirect: "error",
        headers: {
          Accept: "application/json",
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        },
        signal: ctrl.signal,
      });
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        this.endpointAvailable = false;
        return null;
      }
      if (!res.ok) return null;
      const contentLenHeader = res.headers?.get?.("content-length");
      if (contentLenHeader) {
        const declaredLen = Number(contentLenHeader);
        if (Number.isFinite(declaredLen) && declaredLen > 65_536) {
          await res.body?.cancel?.().catch(() => undefined);
          return null;
        }
      }
      let rawText: string;
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              totalBytes += value.byteLength;
              if (totalBytes > 65_536) {
                await reader.cancel().catch(() => undefined);
                return null;
              }
              chunks.push(value);
            }
          }
        } finally {
          reader.releaseLock();
        }
        rawText = Buffer.concat(chunks).toString("utf8");
      } else {
        rawText = await res.text();
        if (Buffer.byteLength(rawText, "utf8") > 65_536) return null;
      }
      const body: unknown = JSON.parse(rawText);
      const parsed = parseLlamaHiddenStateTelemetry(body);
      if (parsed) this.endpointAvailable = true;
      return parsed;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Synchronous H1.2 `HiddenStateProbeAdapter` implementation (zero network I/O). */
  scoreUncertainty(input: {
    tokenLogprobs?: readonly { token: string; logprob: number }[];
    hiddenStateSummary?: readonly number[];
  }): { uncertainty: number; shouldAbstain: boolean } {
    const signals: number[] = [];
    if (input.hiddenStateSummary && input.hiddenStateSummary.length > 0) {
      signals.push(
        scoreHiddenStateSummarySep(input.hiddenStateSummary, this.sepLinearWeights, this.sepBias),
      );
    }
    if (input.tokenLogprobs && input.tokenLogprobs.length > 0) {
      const tier1 = computeStreamingSpanEntropy(
        input.tokenLogprobs.map((t) => ({ token: t.token, logprob: t.logprob })),
      );
      signals.push(tier1.normalizedUncertainty);
    }
    const uncertainty =
      signals.length > 0
        ? Number((signals.reduce((acc, v) => acc + v, 0) / signals.length).toFixed(4))
        : 0;
    return {
      uncertainty,
      shouldAbstain: uncertainty > this.abstentionThreshold,
    };
  }

  /**
   * Full end-to-end probe evaluation: uses patched `llama-server` SEPs + Lookback Lens telemetry
   * when available, falling back cleanly to Tier-1 `n_probs` + Tier-2 KLE on stock `llama-server`.
   */
  async evaluate(input: {
    tokenLogprobs?: readonly TokenLogprobEntry[];
    kle?: KernelLanguageEntropyResult | null;
    inlineTelemetry?: unknown;
    slotId?: number;
  }): Promise<HiddenStateProbeEvaluation> {
    const telemetry =
      parseLlamaHiddenStateTelemetry(input.inlineTelemetry) ??
      (await this.fetchLastGenerationProbe({ slotId: input.slotId }));

    const tier1 =
      input.tokenLogprobs && input.tokenLogprobs.length > 0
        ? computeStreamingSpanEntropy(input.tokenLogprobs)
        : null;

    if (telemetry) {
      const sepScore =
        telemetry.hiddenStateSummary && telemetry.hiddenStateSummary.length > 0 && this.sepLinearWeights
          ? scoreHiddenStateSummarySep(
              telemetry.hiddenStateSummary,
              this.sepLinearWeights,
              this.sepBias,
            )
          : telemetry.sepEntropyScore;
      const lookbackRisk = scoreLookbackLensRisk(
        telemetry.lookbackRatio,
        telemetry.headLookbackRatios,
      );
      const probeCombined = Number(clamp01(sepScore * 0.55 + lookbackRisk * 0.45).toFixed(4));
      const fused = fuseUncertaintyScore({
        tier1,
        kle: input.kle,
        probeUncertainty: probeCombined,
      });
      return {
        mode: "patched_hidden_state",
        uncertainty: fused.score,
        shouldAbstain: fused.score > this.abstentionThreshold,
        sepScore,
        lookbackHallucinationRisk: lookbackRisk,
        reason: `Patched hidden-state probe active (SEP=${sepScore.toFixed(3)}, LookbackRisk=${lookbackRisk.toFixed(3)}, fused=${fused.score.toFixed(3)}).`,
      };
    }

    // Graceful stock llama-server fallback: fuse Tier-1 n_probs + Tier-2 KLE only
    const fallbackFused = fuseUncertaintyScore({
      tier1,
      kle: input.kle,
      probeUncertainty: null,
    });
    return {
      mode: "stock_fallback",
      uncertainty: fallbackFused.score,
      shouldAbstain: fallbackFused.score > this.abstentionThreshold,
      sepScore: null,
      lookbackHallucinationRisk: null,
      reason: `Stock llama-server fallback active (signals=${fallbackFused.signals.join("+") || "none"}, fused=${fallbackFused.score.toFixed(3)}).`,
    };
  }
}
