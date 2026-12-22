import {
  assertNoForbiddenEngagementKeys,
  FOREGROUND_APP_CATEGORY_VALUES,
  TRIGGER_CATEGORY_VALUES,
  type InterruptionDecision,
  type InterruptionEventRecord,
  type InterruptionTriggerCategory,
  type InterruptionUserReaction,
} from "../interruptionTelemetry.ts";
import type {
  AnytimeValidConfidenceSequence,
  InterruptionContextFeatures,
  InterruptionRecencyBucket,
  InterruptionUrgencyBucket,
} from "./types.ts";

export const DEFAULT_MIN_TOTAL_SAMPLES = 40 as const;
export const DEFAULT_MIN_VALIDATION_SAMPLES = 12 as const;
export const DEFAULT_TRAIN_FRACTION = 0.7 as const;
export const DEFAULT_MIN_UTILITY_GAIN = 0.01 as const;
export const DEFAULT_MIN_FALSE_INTERRUPTION_DROP = 0.01 as const;
export const DEFAULT_V4_HOURLY_BUDGET = 3 as const;

/** Minimum non-zero exploration epsilon matching DR-OPE positivity floor `p(a|x) >= 0.05`. */
export const MIN_ACTIVE_EXPLORATION_EPSILON = 0.05 as const;

/** Default safe exploration epsilon (`0.05` = 5% bounded exploration strictly outside hard bounds). */
export const DEFAULT_SAFE_EXPLORATION_EPSILON = 0.05 as const;

/** Default anytime-valid LCB significance level (`alpha = 0.05`). */
export const DEFAULT_DR_OPE_ALPHA = 0.05 as const;

/** Default L2 ridge regularization penalty for the low-dimensional contextual bandit. */
export const DEFAULT_BANDIT_L2_LAMBDA = 2.0 as const;

/** Rolling 7-day window (ms) for automatic safety rollback on `silenced + dismissed` spike. */
export const ROLLING_7D_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Rolling 7-day `silenced + dismissed` count threshold triggering immediate fallback to v4. */
export const DEFAULT_ROLLING_7D_NEGATIVE_THRESHOLD = 10 as const;

/** Rolling 7-day `silenced + dismissed` rate threshold (with >= 6 resolved events). */
export const DEFAULT_ROLLING_7D_NEGATIVE_RATE_THRESHOLD = 0.45 as const;

/** Maximum consecutive negative reactions before automatic rollback (strictly `<= 10`). */
export const DEFAULT_CONSECUTIVE_NEGATIVE_ROLLBACK = 5 as const;

/** Trailing reaction window size for mixed/intermittent regime-shift rollback detection. */
export const DEFAULT_REGIME_SHIFT_WINDOW = 10 as const;

/** Negative count within trailing window triggering immediate rollback (strictly `<= 10`). */
export const DEFAULT_REGIME_SHIFT_NEGATIVE_COUNT = 7 as const;

/** Cumulative negative reward shock within trailing window triggering immediate rollback. */
export const DEFAULT_REGIME_SHIFT_SHOCK_THRESHOLD = -7.0 as const;

/**
 * Default a-priori lower bound for `computeAnytimeValidLcb` when a caller omits `lowerBound`.
 * Matches `1 / MIN_ACTION_PROPENSITY = 20` so standalone IPS / DR-OPE streams with `p_min = 0.05`
 * rare lower-tail swings automatically hold strict time-uniform Type-I error `<= alpha`.
 */
export const DEFAULT_ANYTIME_LCB_LOWER_BOUND = -20;

export const BANDIT_ACTIVE_ATTENTION_STATES = [
  "conversational",
  "idle_at_desk",
  "away_from_desk",
] as const;

export const SURFACED_DECISIONS: ReadonlySet<InterruptionDecision> = new Set([
  "deliver_desktop",
  "overlay_non_intrusive",
  "route_mobile",
]);

export const NEGATIVE_REACTIONS: ReadonlySet<InterruptionUserReaction> = new Set([
  "dismissed",
  "silenced",
  "cancelled",
  "ignored",
]);

const TRIGGER_DEFAULT_URGENCY: Readonly<Record<InterruptionTriggerCategory, number>> = {
  voice_alert: 0.85,
  reminder: 0.78,
  agenda: 0.75,
  build_result: 0.7,
  mission: 0.62,
  system_notice: 0.55,
  routine: 0.35,
  proactive_checkin: 0.25,
  other: 0.4,
};

const BETTING_KELLY_GRID: readonly { readonly c: number; readonly w: number }[] = [
  { c: 0.04, w: 0.08 },
  { c: 0.12, w: 0.12 },
  { c: 0.28, w: 0.16 },
  { c: 0.55, w: 0.2 },
  { c: 0.82, w: 0.22 },
  { c: 0.99, w: 0.22 },
];

export function clamp01(value: unknown, fallback = 0.5): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

export function createDefaultExplorationPrng(seed = 0x5eed7401): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function bucketRecencyMs(timeSinceLastInterruptionMs: number): InterruptionRecencyBucket {
  if (!Number.isFinite(timeSinceLastInterruptionMs) || timeSinceLastInterruptionMs < 0) {
    return "fresh_gt_60m";
  }
  if (timeSinceLastInterruptionMs < 5 * 60_000) return "burst_lt_5m";
  if (timeSinceLastInterruptionMs < 20 * 60_000) return "recent_5_20m";
  if (timeSinceLastInterruptionMs < 60 * 60_000) return "moderate_20_60m";
  return "fresh_gt_60m";
}

export function bucketUrgencyScore(urgencyScore: number): InterruptionUrgencyBucket {
  const u = clamp01(urgencyScore, 0.5);
  if (u < 0.4) return "low";
  if (u < 0.7) return "medium";
  return "high";
}

export function inferUrgencyScoreFromRecord(record: InterruptionEventRecord): number {
  if (typeof record.urgencyScore === "number" && Number.isFinite(record.urgencyScore)) {
    return clamp01(record.urgencyScore, 0.5);
  }
  if (typeof record.epistemicValue === "number" && Number.isFinite(record.epistemicValue)) {
    return clamp01(record.epistemicValue, 0.5);
  }
  if (typeof record.expectedFreeEnergy === "number" && Number.isFinite(record.expectedFreeEnergy)) {
    return clamp01(0.5 - record.expectedFreeEnergy * 0.5, 0.5);
  }
  return TRIGGER_DEFAULT_URGENCY[record.triggerCategory] ?? 0.4;
}

export function extractBanditFeatureVectorImpl(features: InterruptionContextFeatures): number[] {
  assertNoForbiddenEngagementKeys(features, "extractBanditFeatureVector");

  const safeRecencyMs =
    typeof features.timeSinceLastInterruptionMs === "number" &&
    Number.isFinite(features.timeSinceLastInterruptionMs) &&
    features.timeSinceLastInterruptionMs >= 0
      ? features.timeSinceLastInterruptionMs
      : 3_600_000;
  const recencyMinutes = Math.min(120, safeRecencyMs / 60_000);
  const recencyLogNorm = Math.log1p(recencyMinutes) / Math.log1p(120);
  const recencyBurst = safeRecencyMs < 5 * 60_000 ? 1 : 0;
  const urgencyScore = clamp01(features.urgencyScore, 0.5);

  const rawHour = features.timeOfDayHour;
  const safeHour =
    typeof rawHour === "number" && Number.isFinite(rawHour)
      ? ((Math.trunc(rawHour) % 24) + 24) % 24
      : 12;
  const angle = (2 * Math.PI * safeHour) / 24;
  // Centered cyclical time-of-day features scaled conservatively so ridge L2 avoids overfitting
  // small-sample UTC hour jitter while still learning genuine diurnal preferences.
  const timeOfDaySin = 0.35 * Math.sin(angle);
  const timeOfDayCos = 0.35 * Math.cos(angle);

  const rawStreak = features.dismissalStreak;
  const safeStreak =
    typeof rawStreak === "number" && Number.isFinite(rawStreak) && rawStreak >= 0
      ? Math.min(10, rawStreak)
      : 0;
  // Acute dismissal fatigue decays over calm intervals (>= 30m break resets acute fatigue)
  const recencyDecay =
    safeRecencyMs >= 30 * 60_000 ? 0 : Math.exp(-(safeRecencyMs / 60_000) / 15);
  const effectiveStreak = safeStreak * recencyDecay;
  const dismissalStreakNorm = Math.min(1, effectiveStreak / 5);

  const vec: number[] = [
    1.0,
    recencyLogNorm,
    recencyBurst,
    urgencyScore,
    timeOfDaySin,
    timeOfDayCos,
    dismissalStreakNorm,
  ];

  for (const trigger of TRIGGER_CATEGORY_VALUES) {
    vec.push(features.triggerCategory === trigger ? 1 : 0);
  }
  for (const app of FOREGROUND_APP_CATEGORY_VALUES) {
    vec.push(features.foregroundAppCategory === app ? 1 : 0);
  }
  for (const state of BANDIT_ACTIVE_ATTENTION_STATES) {
    vec.push(features.attentionState === state ? 1 : 0);
  }

  return vec;
}

export function solveRegularizedRidgeImpl(
  designRows: readonly (readonly number[])[],
  targets: readonly number[],
  l2Lambda: number = DEFAULT_BANDIT_L2_LAMBDA,
): number[] | null {
  const n = designRows.length;
  if (n === 0 || n !== targets.length) return null;
  if (typeof l2Lambda !== "number" || !Number.isFinite(l2Lambda) || l2Lambda <= 0) return null;
  const d = designRows[0]?.length ?? 0;
  if (d === 0) return null;

  const a: number[][] = Array.from({ length: d }, (_, r) => {
    const row = new Array<number>(d + 1).fill(0);
    // Do not heavily penalize intercept bias (use tiny 1e-4 ridge on bias, full lambda on features)
    row[r] = r === 0 ? 1e-4 : l2Lambda;
    return row;
  });

  for (let i = 0; i < n; i += 1) {
    const x = designRows[i];
    const y = targets[i];
    if (!x || x.length !== d || typeof y !== "number" || !Number.isFinite(y)) return null;
    for (let r = 0; r < d; r += 1) {
      const xr = x[r] ?? Number.NaN;
      if (!Number.isFinite(xr)) return null;
      const row = a[r];
      if (!row) return null;
      row[d] = (row[d] ?? 0) + xr * y;
      for (let c = r; c < d; c += 1) {
        const xc = x[c] ?? Number.NaN;
        if (!Number.isFinite(xc)) return null;
        row[c] = (row[c] ?? 0) + xr * xc;
      }
    }
  }
  // Fill symmetric lower triangle
  for (let r = 0; r < d; r += 1) {
    const rowR = a[r];
    if (!rowR) return null;
    for (let c = 0; c < r; c += 1) {
      const rowC = a[c];
      if (!rowC) return null;
      rowR[c] = rowC[r] ?? 0;
    }
  }

  // Forward elimination with partial pivoting
  for (let col = 0; col < d; col += 1) {
    let pivotRow = col;
    let maxAbs = Math.abs(a[col]?.[col] ?? 0);
    for (let r = col + 1; r < d; r += 1) {
      const v = Math.abs(a[r]?.[col] ?? 0);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (!Number.isFinite(maxAbs) || maxAbs < 1e-12) return null;
    if (pivotRow !== col) {
      const tmp = a[col];
      const swapRow = a[pivotRow];
      if (!tmp || !swapRow) return null;
      a[col] = swapRow;
      a[pivotRow] = tmp;
    }
    const pivotRowArr = a[col];
    const pivot = pivotRowArr?.[col];
    if (!pivotRowArr || typeof pivot !== "number" || !Number.isFinite(pivot) || pivot === 0) {
      return null;
    }
    for (let r = col + 1; r < d; r += 1) {
      const rowR = a[r];
      if (!rowR) return null;
      const factor = (rowR[col] ?? 0) / pivot;
      if (!Number.isFinite(factor)) return null;
      rowR[col] = 0;
      for (let c = col + 1; c <= d; c += 1) {
        rowR[c] = (rowR[c] ?? 0) - factor * (pivotRowArr[c] ?? 0);
      }
    }
  }

  // Back substitution
  const weights = new Array<number>(d).fill(0);
  for (let r = d - 1; r >= 0; r -= 1) {
    const rowR = a[r];
    if (!rowR) return null;
    let sum = rowR[d] ?? 0;
    for (let c = r + 1; c < d; c += 1) {
      sum -= (rowR[c] ?? 0) * (weights[c] ?? 0);
    }
    const diag = rowR[r] ?? 0;
    const w = sum / diag;
    if (!Number.isFinite(w)) return null;
    weights[r] = Number(w.toFixed(6));
  }
  return weights;
}

export function dotProductFinite(weights: readonly number[], features: readonly number[]): number | null {
  if (weights.length !== features.length || weights.length === 0) return null;
  let sum = 0;
  for (let i = 0; i < weights.length; i += 1) {
    const w = weights[i];
    const f = features[i];
    if (typeof w !== "number" || typeof f !== "number" || !Number.isFinite(w) || !Number.isFinite(f)) {
      return null;
    }
    sum += w * f;
  }
  return Number.isFinite(sum) ? sum : null;
}

export function computeAnytimeValidLcbImpl(
  samples: readonly number[],
  options: {
    alpha?: number;
    priorVariance?: number;
    lowerBound?: number;
    upperCap?: number | null;
    activeMask?: readonly boolean[];
  } = {},
): AnytimeValidConfidenceSequence {
  const alpha = options.alpha ?? DEFAULT_DR_OPE_ALPHA;
  const rho = options.priorVariance ?? 1.5;
  const hasLowerBound = options.lowerBound !== undefined;
  const rawLowerBound = options.lowerBound ?? DEFAULT_ANYTIME_LCB_LOWER_BOUND;
  const hasUpperCap = options.upperCap !== undefined && options.upperCap !== null;
  const upperCap =
    options.upperCap === null || options.upperCap === undefined ? null : options.upperCap;
  const invalid = (): AnytimeValidConfidenceSequence => ({
    n: samples.length,
    alpha: Number.isFinite(alpha) ? alpha : DEFAULT_DR_OPE_ALPHA,
    mean: Number.NaN,
    lcb: Number.NEGATIVE_INFINITY,
    ucb: Number.POSITIVE_INFINITY,
    radius: Number.POSITIVE_INFINITY,
    varianceSum: Number.NaN,
    valid: false,
  });

  if (
    samples.length === 0 ||
    typeof alpha !== "number" ||
    !Number.isFinite(alpha) ||
    alpha <= 0 ||
    alpha >= 0.5 ||
    typeof rho !== "number" ||
    !Number.isFinite(rho) ||
    rho <= 0 ||
    (hasLowerBound && (typeof rawLowerBound !== "number" || !Number.isFinite(rawLowerBound))) ||
    (hasUpperCap && (typeof upperCap !== "number" || !Number.isFinite(upperCap)))
  ) {
    return invalid();
  }

  for (let i = 0; i < samples.length; i += 1) {
    if (typeof samples[i] !== "number" || !Number.isFinite(samples[i])) return invalid();
  }

  const n = samples.length;
  const mask = options.activeMask;
  const useMask = Array.isArray(mask) && mask.length === n;
  const activeSamples: number[] = useMask
    ? samples.filter((_, i) => mask[i] === true)
    : [...samples];

  if (activeSamples.length === 0) {
    return {
      n,
      alpha,
      mean: 0,
      lcb: 0,
      ucb: 0,
      radius: 0,
      varianceSum: 0,
      valid: true,
    };
  }

  const m = activeSamples.length;
  const scale = m / n;
  const rawMean = (activeSamples.reduce((s, v) => s + v, 0) / m) * scale;

  // Apply optional pointwise upperCap (`min(X, c) <= X` preserves `E[min(X, c)] <= E[X]`),
  // track observed extrema, and accumulate predictable squared deviations for diagnostics.
  const xs = new Array<number>(m);
  let minObs = Number.POSITIVE_INFINITY;
  let maxObs = Number.NEGATIVE_INFINITY;
  let runningSum = 0;
  let predictableVarianceSum = 0;
  for (let i = 0; i < m; i += 1) {
    const raw = activeSamples[i];
    if (typeof raw !== "number" || !Number.isFinite(raw)) return invalid();
    const x = upperCap !== null ? Math.min(raw, upperCap) : raw;
    xs[i] = x;
    if (x < minObs) minObs = x;
    if (x > maxObs) maxObs = x;
    const predMean = i === 0 ? 0 : runningSum / i;
    const diff = x - predMean;
    predictableVarianceSum += diff * diff;
    runningSum += x;
  }

  const lowerBound = Math.min(rawLowerBound, minObs);
  const logInvAlpha = Math.log(1 / alpha);

  let lcbActive: number;
  if (maxObs <= lowerBound) {
    lcbActive = lowerBound;
  } else {
    const rejectsNull = (mu0: number): boolean => {
      const denom = mu0 - lowerBound;
      if (!(denom > 0)) return true;
      let maxLog = Number.NEGATIVE_INFINITY;
      const logTerms = new Array<number>(BETTING_KELLY_GRID.length);
      for (let g = 0; g < BETTING_KELLY_GRID.length; g += 1) {
        const entry = BETTING_KELLY_GRID[g];
        if (!entry) {
          logTerms[g] = Number.NEGATIVE_INFINITY;
          continue;
        }
        let lw = Math.log(entry.w);
        for (let i = 0; i < m; i += 1) {
          const xi = xs[i];
          if (typeof xi !== "number") {
            lw = Number.NEGATIVE_INFINITY;
            break;
          }
          const factor = 1 - entry.c + entry.c * ((xi - lowerBound) / denom);
          if (!(factor > 0)) {
            lw = Number.NEGATIVE_INFINITY;
            break;
          }
          lw += Math.log(factor);
        }
        logTerms[g] = lw;
        if (lw > maxLog) maxLog = lw;
      }
      if (!Number.isFinite(maxLog)) return false;
      let sumExp = 0;
      for (let g = 0; g < logTerms.length; g += 1) {
        const lw = logTerms[g];
        if (typeof lw === "number" && Number.isFinite(lw)) {
          sumExp += Math.exp(lw - maxLog);
        }
      }
      if (!(sumExp > 0)) return false;
      return maxLog + Math.log(sumExp) >= logInvAlpha;
    };

    // Because each factor `1 - c + c * (X_i - L) / (mu0 - L)` is strictly decreasing in `mu0 > L`,
    // `M_m(mu0)` is strictly decreasing in `mu0`, so bisection locates the unique exact LCB.
    let lo = lowerBound;
    let hi = maxObs;
    for (let it = 0; it < 44; it += 1) {
      const mid = 0.5 * (lo + hi);
      if (rejectsNull(mid)) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    lcbActive = Math.min(lo, runningSum / m);
  }

  const lcb = lcbActive * scale;
  const radius = Math.max(0, rawMean - lcb);
  const ucb = rawMean + radius;
  if (!Number.isFinite(rawMean) || !Number.isFinite(radius) || !Number.isFinite(lcb)) {
    return invalid();
  }

  return {
    n,
    alpha,
    mean: Number(rawMean.toFixed(4)),
    lcb: Number(lcb.toFixed(4)),
    ucb: Number(ucb.toFixed(4)),
    radius: Number(radius.toFixed(4)),
    varianceSum: Number(predictableVarianceSum.toFixed(4)),
    valid: true,
  };
}
