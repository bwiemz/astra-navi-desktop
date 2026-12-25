import type { Embedder } from "./embedder.ts";
import { TOOLS, type PolicyContext, type ToolSequenceGuard } from "./permissions.ts";
import { listOfWords, textsIn, type WordsKept } from "./wordsKept.ts";

/**
 * Locked-Down Low-Latency Semantic Cache for Verified Safe Utility Queries.
 *
 * Security invariants (R-3):
 * - Strictly restricted to `ship_status` (read-only) and read-only / polarity-exact `sound`
 *   actions. `windows` (`close`), `reminders` (`cancel`), `agenda` (`LOCAL_ONLY_RESULT_TOOLS` /
 *   `private_read`), and `weather` (`exfil_egress`) are permanently excluded.
 * - Polarity-exact verb validation ensures antonyms (`mute` vs `unmute`, `pause` vs `play`,
 *   `next` vs `previous`, `get_volume` vs `set_volume`) and negated queries (`don't mute`)
 *   can NEVER alias even at >= 0.99 cosine similarity.
 * - Any numeric slot mismatch (e.g. "volume 40" vs "volume 80") refuses cache reuse.
 * - Unconditional bypass when `readOutsideText`, `visualTaint`, `handsOff`, `away`, `dryRun`,
 *   `antiCheatLocked` / `AntiCheatBoundaryGuard`, or `ToolSequenceGuard` flags the turn.
 * - Callers (e.g. `Brain`) MUST still dispatch every cache hit through `guarded()`,
 *   `ToolSequenceGuard`, and `ActionLog` — never short-circuiting before policy gates.
 */

export const CACHEABLE_SAFE_TOOLS: ReadonlySet<string> = new Set<string>([
  TOOLS.shipStatus,
  TOOLS.sound,
]);

export const CACHEABLE_SOUND_ACTIONS = [
  "get_volume",
  "now_playing",
  "set_volume",
  "mute",
  "unmute",
  "play",
  "pause",
  "play_pause",
  "next",
  "previous",
] as const;

export type CacheableSoundAction = (typeof CACHEABLE_SOUND_ACTIONS)[number];

const CACHEABLE_SOUND_ACTION_SET: ReadonlySet<string> = new Set<string>(CACHEABLE_SOUND_ACTIONS);

export interface CachedToolDispatch {
  query: string;
  tool: string;
  args: Record<string, unknown>;
  numbers: number[];
  /** Explicit action polarity for `sound` entries so antonyms never alias. */
  actionPolarity?: CacheableSoundAction;
  vector?: Float32Array;
  createdAtMs: number;
  hits: number;
}

export type SemanticCacheBypassReason =
  | "bypass_tainted"
  | "bypass_visual_taint"
  | "bypass_hands_off"
  | "bypass_away"
  | "bypass_dry_run"
  | "bypass_anti_cheat"
  | "bypass_sequence_guard";

export interface SemanticCacheLookupResult {
  hit: boolean;
  reason:
    | SemanticCacheBypassReason
    | "polarity_mismatch"
    | "number_mismatch"
    | "miss"
    | "exact"
    | "semantic";
  tool?: string;
  args?: Record<string, unknown>;
  similarity?: number;
}

export interface SemanticCacheLookupPolicy {
  readOutsideText?: boolean;
  visualTaint?: boolean;
  handsOff?: boolean;
  away?: boolean;
  dryRun?: boolean;
  antiCheatLocked?: boolean;
  antiCheatGuard?: { isVirtualHidLocked(): boolean } | null;
  sequenceGuard?: ToolSequenceGuard | null;
  sequenceSession?: string;
  policyContext?: PolicyContext;
}

const NEGATION_RE =
  /\b(?:don'?t|do\s+not|never|cannot|can'?t|won'?t|not|avoid|cancel|undo)\b|しないで|やめて|不要|别/i;

function normalizeQuery(text: string): string {
  return text.trim().toLowerCase().replace(/(?<![.?!。！？])[.?!。！？]+$/g, "").replace(/\s+/g, " ");
}

function hasNegation(norm: string): boolean {
  return NEGATION_RE.test(norm);
}

function extractNumbers(text: string): number[] {
  const matches = text.match(/-?\d+(?:\.\d+)?/g) ?? [];
  return matches.map((m) => Number.parseFloat(m)).filter((n) => Number.isFinite(n));
}

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((v, idx) => v === b[idx]);
}

/**
 * Extracts an unambiguous action polarity for `TOOLS.sound` queries.
 * Returns `"ambiguous"` when conflicting polarities appear in the same utterance
 * (e.g. `"mute and unmute"` or `"play or pause"` without explicit toggle), or `null`
 * when no known sound action verb is present.
 */
export function extractSoundPolarity(query: string): CacheableSoundAction | "ambiguous" | null {
  const norm = normalizeQuery(query);
  if (!norm || hasNegation(norm)) return "ambiguous";

  const matches = new Set<CacheableSoundAction>();

  // Explicit toggle checked before separate play/pause tokens.
  const isToggle = /\b(?:toggle\s+(?:play(?:back)?|music|audio)|play[\s_/-]pause)\b/i.test(norm);
  if (isToggle) {
    matches.add("play_pause");
  }

  // Unmute MUST be checked distinctly from mute (word boundary prevents "unmute" matching \bmute\b).
  if (
    /\b(?:unmute|unsilence)\b|\b(?:restore|turn\s+back\s+on)\s+(?:the\s+)?(?:sound|audio|volume)\b|ミュート解除|消音解除|取消静音/i.test(
      norm,
    )
  ) {
    matches.add("unmute");
  }
  if (/\b(?:mute|silence)\b|ミュート(?!解除)|消音(?!解除)|(?<!取消)静音/i.test(norm)) {
    matches.add("mute");
  }

  if (!isToggle) {
    if (/\b(?:unpause|resume|play|continue)\b|再生|继续播放|播放/i.test(norm)) {
      // Avoid matching "now playing" / "what's playing" as "play"
      if (
        !/\b(?:now\s+playing|what(?:'s|s|\s+is)\s+(?:currently\s+)?playing|currently\s+playing)\b/i.test(
          norm,
        )
      ) {
        matches.add("play");
      }
    }
    if (/\b(?:pause|halt)\b|一時停止|暂停/i.test(norm)) {
      matches.add("pause");
    }
  }

  if (/\b(?:next|skip|forward)\b|次の曲|下一首/i.test(norm)) {
    matches.add("next");
  }
  if (/\b(?:prev|previous|prior|back\s+a\s+(?:song|track)|last\s+(?:song|track))\b|前の曲|上一首/i.test(norm)) {
    matches.add("previous");
  }

  if (
    /\b(?:now\s+playing|what(?:'s|s|\s+is)\s+(?:currently\s+)?playing|which\s+(?:song|track)|what\s+(?:song|track|tune)|currently\s+playing)\b|何(?:の曲|が流れ)|正在播放|什么歌/i.test(
      norm,
    )
  ) {
    matches.add("now_playing");
  }

  if (
    /\b(?:get|check|show|current|what(?:'s|s|\s+is)|how\s+loud)\b[\s\S]{0,24}\b(?:vol|volume|audio\s+level)\b|\bhow\s+loud\s+is\b|音量は|音量確認|现在音量/i.test(
      norm,
    )
  ) {
    matches.add("get_volume");
  }

  if (
    /\b(?:set|change|turn|adjust|put|make|raise|lower)\b[\s\S]{0,32}\b(?:vol|volume|sound|audio)\b|\b(?:vol|volume)\s+(?:to\s+)?\d+|音量.*?\d+|音量(?:を|调)|调到/i.test(
      norm,
    )
  ) {
    matches.add("set_volume");
  }

  if (matches.size === 0) return null;
  if (matches.size > 1) return "ambiguous";
  return [...matches][0] ?? null;
}

function validateCacheableInvocation(
  norm: string,
  tool: string,
  args: Record<string, unknown>,
): { ok: true; sanitizedArgs: Record<string, unknown>; actionPolarity?: CacheableSoundAction } | { ok: false } {
  if (!CACHEABLE_SAFE_TOOLS.has(tool)) return { ok: false };
  if (hasNegation(norm)) return { ok: false };

  if (tool === TOOLS.shipStatus) {
    // `ship_status` takes no parameters; reject unexpected/injected args and sound action verbs.
    if (Object.keys(args).length > 0) return { ok: false };
    if (extractSoundPolarity(norm) !== null) return { ok: false };
    return { ok: true, sanitizedArgs: {} };
  }

  if (tool === TOOLS.sound) {
    const action = typeof args["action"] === "string" ? args["action"] : "";
    if (!CACHEABLE_SOUND_ACTION_SET.has(action)) return { ok: false };
    const typedAction = action as CacheableSoundAction;
    const queryPolarity = extractSoundPolarity(norm);
    if (queryPolarity === "ambiguous" || queryPolarity !== typedAction) {
      return { ok: false };
    }
    if (typedAction === "set_volume") {
      const level = args["level"];
      if (typeof level !== "number" || !Number.isFinite(level) || level < 0 || level > 100) {
        return { ok: false };
      }
      const nums = extractNumbers(norm);
      if (nums.length === 0 || !nums.includes(level)) {
        return { ok: false };
      }
      return {
        ok: true,
        sanitizedArgs: { action: typedAction, level },
        actionPolarity: typedAction,
      };
    }
    return {
      ok: true,
      sanitizedArgs: { action: typedAction },
      actionPolarity: typedAction,
    };
  }

  return { ok: false };
}

function cosineSim(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i += 1) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 1e-8 ? dot / denom : 0;
}

export class SemanticCommandCache {
  private readonly embedder: Embedder | null;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly minSimilarity: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CachedToolDispatch>();

  constructor(
    options: {
      embedder?: Embedder | null;
      maxEntries?: number;
      ttlMs?: number;
      minSimilarity?: number;
      now?: () => number;
    } = {},
  ) {
    this.embedder = options.embedder ?? null;
    this.maxEntries = Math.max(8, options.maxEntries ?? 128);
    this.ttlMs = Math.max(1000, options.ttlMs ?? 30 * 60_000);
    this.minSimilarity = Math.max(0.75, Math.min(0.99, options.minSimilarity ?? 0.91));
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  /** Stores a verified safe tool invocation for future fast-path lookup. */
  async record(
    query: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<boolean> {
    if (!CACHEABLE_SAFE_TOOLS.has(tool)) return false;
    const norm = normalizeQuery(query);
    if (!norm || norm.length > 160) return false;

    const validated = validateCacheableInvocation(norm, tool, args);
    if (!validated.ok) return false;

    let vector: Float32Array | undefined;
    if (this.embedder) {
      try {
        const vecs = await this.embedder.embed([norm], "query");
        vector = vecs[0];
      } catch {
        vector = undefined;
      }
    }

    if (this.entries.has(norm)) this.entries.delete(norm);
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
      else break;
    }

    this.entries.set(norm, {
      query: norm,
      tool,
      args: structuredClone(validated.sanitizedArgs),
      numbers: extractNumbers(norm),
      ...(validated.actionPolarity ? { actionPolarity: validated.actionPolarity } : {}),
      vector,
      createdAtMs: this.now(),
      hits: 0,
    });
    return true;
  }

  private isSequenceGuardBlocked(
    entry: CachedToolDispatch,
    policy: SemanticCacheLookupPolicy,
  ): boolean {
    if (!policy.sequenceGuard) return false;
    const evaluation = policy.sequenceGuard.evaluate(entry.tool, entry.args, {
      ...(policy.policyContext ? { context: policy.policyContext } : {}),
      ...(policy.sequenceSession ? { session: policy.sequenceSession } : {}),
    });
    return evaluation.toxic || evaluation.blocked || evaluation.stepUpRequired;
  }

  async lookup(
    query: string,
    policy: SemanticCacheLookupPolicy = {},
  ): Promise<SemanticCacheLookupResult> {
    if (policy.readOutsideText) return { hit: false, reason: "bypass_tainted" };
    if (policy.visualTaint) return { hit: false, reason: "bypass_visual_taint" };
    if (policy.handsOff) return { hit: false, reason: "bypass_hands_off" };
    if (policy.away) return { hit: false, reason: "bypass_away" };
    if (policy.dryRun) return { hit: false, reason: "bypass_dry_run" };
    if (policy.antiCheatLocked || policy.antiCheatGuard?.isVirtualHidLocked()) {
      return { hit: false, reason: "bypass_anti_cheat" };
    }

    const norm = normalizeQuery(query);
    if (!norm || norm.length > 160) return { hit: false, reason: "miss" };
    if (hasNegation(norm)) return { hit: false, reason: "polarity_mismatch" };

    const currentMs = this.now();
    for (const [k, entry] of this.entries.entries()) {
      if (currentMs - entry.createdAtMs > this.ttlMs) {
        this.entries.delete(k);
      }
    }

    const qNumbers = extractNumbers(norm);
    const exact = this.entries.get(norm);
    if (exact && CACHEABLE_SAFE_TOOLS.has(exact.tool)) {
      if (exact.tool === TOOLS.sound) {
        const qPolarity = extractSoundPolarity(norm);
        if (qPolarity === "ambiguous" || qPolarity === null || qPolarity !== exact.actionPolarity) {
          return { hit: false, reason: "polarity_mismatch", similarity: 1 };
        }
      }
      if (!sameNumbers(qNumbers, exact.numbers)) {
        return { hit: false, reason: "number_mismatch", similarity: 1 };
      }
      if (this.isSequenceGuardBlocked(exact, policy)) {
        return { hit: false, reason: "bypass_sequence_guard", similarity: 1 };
      }
      exact.hits += 1;
      return {
        hit: true,
        reason: "exact",
        tool: exact.tool,
        args: structuredClone(exact.args),
        similarity: 1,
      };
    }

    if (!this.embedder || this.entries.size === 0) {
      return { hit: false, reason: "miss" };
    }

    let qVec: Float32Array | undefined;
    try {
      const res = await this.embedder.embed([norm], "query");
      qVec = res[0];
    } catch {
      return { hit: false, reason: "miss" };
    }
    if (!qVec) return { hit: false, reason: "miss" };

    const querySoundPolarity = extractSoundPolarity(norm);
    let best: { entry: CachedToolDispatch; sim: number } | null = null;
    let bestPolarityMismatchSim: number | null = null;

    for (const entry of this.entries.values()) {
      if (!entry.vector || !CACHEABLE_SAFE_TOOLS.has(entry.tool)) continue;
      const sim = cosineSim(qVec, entry.vector);
      if (sim < this.minSimilarity) continue;
      if (entry.tool === TOOLS.sound) {
        if (
          querySoundPolarity === "ambiguous" ||
          querySoundPolarity === null ||
          querySoundPolarity !== entry.actionPolarity
        ) {
          if (bestPolarityMismatchSim === null || sim > bestPolarityMismatchSim) {
            bestPolarityMismatchSim = sim;
          }
          continue;
        }
      } else if (entry.tool === TOOLS.shipStatus && querySoundPolarity !== null) {
        // Explicit sound action verbs (e.g. "unmute audio") must never semantically alias to ship_status.
        if (bestPolarityMismatchSim === null || sim > bestPolarityMismatchSim) {
          bestPolarityMismatchSim = sim;
        }
        continue;
      }
      if (!best || sim > best.sim) {
        best = { entry, sim };
      }
    }

    if (!best) {
      if (bestPolarityMismatchSim !== null) {
        return {
          hit: false,
          reason: "polarity_mismatch",
          similarity: Number(bestPolarityMismatchSim.toFixed(4)),
        };
      }
      return { hit: false, reason: "miss" };
    }
    if (!sameNumbers(qNumbers, best.entry.numbers)) {
      return {
        hit: false,
        reason: "number_mismatch",
        similarity: Number(best.sim.toFixed(4)),
      };
    }
    if (this.isSequenceGuardBlocked(best.entry, policy)) {
      return {
        hit: false,
        reason: "bypass_sequence_guard",
        similarity: Number(best.sim.toFixed(4)),
      };
    }
    best.entry.hits += 1;
    return {
      hit: true,
      reason: "semantic",
      tool: best.entry.tool,
      args: structuredClone(best.entry.args),
      similarity: Number(best.sim.toFixed(4)),
    };
  }

  clear(): void {
    this.entries.clear();
  }

  readonly words: WordsKept = listOfWords<CachedToolDispatch>({
    all: () => [...this.entries.values()],
    words: (entry) => [entry.query, ...textsIn(entry.args)],
    at: (entry) => entry.createdAtMs,
    remove: (gone) => {
      for (const [key, entry] of this.entries) if (gone.has(entry)) this.entries.delete(key);
    },
  });
}
