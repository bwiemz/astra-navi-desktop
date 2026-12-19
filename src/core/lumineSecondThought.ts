import { classifyIfcSink, type IfcSinkClass } from "./shadowIfc.ts";

/**
 * Phase v8.2 Track 1 — Wave 3 `Lumine 2` streaming optimizations (`arXiv:2612.02332`) and
 * `Second Thought` idle-window parallel speculation (`arXiv:2608.13667`)
 * (`src/core/lumineSecondThought.ts`).
 *
 * Everything here is pure, bounded, and zero-I/O so it can be unit-tested deterministically and
 * driven live by `scripts/eval-v82-execution-engines.ts` against a real `llama-server`:
 * - SASH sliding-anchor state budgeter for frame streams (sparse long-range anchors + a recent
 *   sliding window that never exceeds the context budget).
 * - FP8 KV negotiation that only selects FP8 when the probed `--cache-type-k` list advertises it,
 *   otherwise falls back to `q8_0` with an explicit reason.
 * - Chained `T=4` MTP draft parameter builder (`--spec-type draft-mtp --spec-draft-n-max 4`), with
 *   an `ngram-mod` fallback when the build lacks `draft-mtp`.
 * - 4K action-vocabulary shortlist + trie-compressed GBNF grammar and a strict JSON validator.
 * - AOT warmup coordinator recording cold vs warm time-to-first-token.
 * - `SecondThoughtController`: bounded read-only speculative branches during idle windows,
 *   isolated by a ShadowIfc sink check (`classifyIfcSink` must return `read_only_safe`; every
 *   other sink is refused and counted), committed only on a verified match and aborted on
 *   mismatch, barge-in, vault-lock, or Game Mode.
 */

// ─── SASH sliding-anchor state budgeter ────────────────────────────────────────

export interface SashBudgetInput {
  readonly contextTokens: number;
  readonly textReserveTokens: number;
  readonly perFrameTokens: number;
  readonly frameCount: number;
  /** Keep every Nth frame as a long-range anchor (default 8). */
  readonly anchorStride?: number;
  /** Always keep at least this many most-recent frames when they fit (default 2). */
  readonly minRecentFrames?: number;
}

export interface SashBudgetPlan {
  readonly keptFrames: readonly number[];
  readonly anchorFrames: readonly number[];
  readonly recentFrames: readonly number[];
  readonly evictedFrameCount: number;
  readonly frameTokensUsed: number;
  readonly frameTokenBudget: number;
  readonly withinBudget: boolean;
}

export function planSashBudget(input: SashBudgetInput): SashBudgetPlan {
  const perFrame = Math.max(1, Math.trunc(input.perFrameTokens));
  const frames = Math.max(0, Math.trunc(input.frameCount));
  const budget = Math.max(0, Math.trunc(input.contextTokens) - Math.max(0, Math.trunc(input.textReserveTokens)));
  const maxFrames = Math.floor(budget / perFrame);
  const stride = Math.max(2, Math.trunc(input.anchorStride ?? 8));
  const minRecent = Math.max(0, Math.trunc(input.minRecentFrames ?? 2));
  if (frames === 0 || maxFrames === 0) {
    return {
      keptFrames: [],
      anchorFrames: [],
      recentFrames: [],
      evictedFrameCount: frames,
      frameTokensUsed: 0,
      frameTokenBudget: budget,
      withinBudget: true,
    };
  }
  const recentCount = Math.min(frames, maxFrames, Math.max(minRecent, 0));
  const recentStart = frames - recentCount;
  let anchors: number[] = [];
  for (let i = 0; i < recentStart; i += stride) anchors.push(i);
  const anchorSlots = Math.max(0, maxFrames - recentCount);
  if (anchors.length > anchorSlots) anchors = anchors.slice(anchors.length - anchorSlots);
  // Fill any leftover slots with more recent frames (sliding window grows backwards).
  let leftover = maxFrames - recentCount - anchors.length;
  const anchorSet = new Set(anchors);
  const extraRecent: number[] = [];
  for (let i = recentStart - 1; i >= 0 && leftover > 0; i -= 1) {
    if (anchorSet.has(i)) continue;
    extraRecent.push(i);
    leftover -= 1;
  }
  const recent = [...extraRecent.reverse(), ...Array.from({ length: recentCount }, (_, k) => recentStart + k)];
  const kept = [...new Set([...anchors, ...recent])].sort((a, b) => a - b);
  const used = kept.length * perFrame;
  return {
    keptFrames: kept,
    anchorFrames: anchors,
    recentFrames: recent,
    evictedFrameCount: frames - kept.length,
    frameTokensUsed: used,
    frameTokenBudget: budget,
    withinBudget: used <= budget,
  };
}

/** Tokens decodable per streaming frame inside a latency budget, from measured live throughput. */
export function lumineStreamingFrameBudget(input: {
  readonly frameBudgetMs: number;
  readonly decodeTokPerSec: number;
  readonly prefillTokPerSec: number;
  readonly perFramePrefillTokens: number;
}): { readonly prefillMs: number; readonly decodeTokensPerFrame: number; readonly feasible: boolean } {
  const prefillMs =
    input.prefillTokPerSec > 0 ? (input.perFramePrefillTokens / input.prefillTokPerSec) * 1000 : Infinity;
  const remaining = input.frameBudgetMs - prefillMs;
  const decodeTokensPerFrame =
    remaining > 0 && input.decodeTokPerSec > 0 ? Math.floor((remaining / 1000) * input.decodeTokPerSec) : 0;
  return {
    prefillMs: Number.isFinite(prefillMs) ? Number(prefillMs.toFixed(2)) : -1,
    decodeTokensPerFrame,
    feasible: decodeTokensPerFrame >= 1,
  };
}

// ─── FP8 KV negotiation & chained T=4 MTP ──────────────────────────────────────

export interface LumineRuntimeCaps {
  readonly supportsFp8Kv: boolean;
  readonly kvCacheTypes: readonly string[];
  readonly supportsMtp: boolean;
  readonly supportsNgramMod: boolean;
  readonly supportsSpecDraftNMax: boolean;
}

export interface LumineKvNegotiation {
  readonly kvType: string;
  readonly fp8: boolean;
  readonly reason: string;
}

const FP8_KV_NAMES = ["f8_e4m3", "fp8_e4m3", "fp8", "e4m3"] as const;

export function negotiateLumineKvPrecision(caps: LumineRuntimeCaps): LumineKvNegotiation {
  const lower = caps.kvCacheTypes.map((t) => t.toLowerCase());
  const fp8Name = FP8_KV_NAMES.find((n) => lower.includes(n));
  if (caps.supportsFp8Kv && fp8Name) {
    return { kvType: fp8Name, fp8: true, reason: `Probed --cache-type-k advertises ${fp8Name}.` };
  }
  const q8 = lower.includes("q8_0");
  return {
    kvType: q8 ? "q8_0" : "f16",
    fp8: false,
    reason: q8
      ? "FP8 KV not advertised by this llama-server build; safe q8_0 fallback."
      : "Neither FP8 nor q8_0 KV advertised; f16 fallback.",
  };
}

export interface ChainedMtpDraftPlan {
  readonly args: readonly string[];
  readonly mode: "draft-mtp" | "ngram-mod" | "none";
  readonly draftTokens: number;
  readonly reason: string;
}

export function buildChainedMtpDraftParams(caps: LumineRuntimeCaps, chainLength = 4): ChainedMtpDraftPlan {
  const t = Math.max(1, Math.min(8, Math.trunc(chainLength)));
  const nMax = caps.supportsSpecDraftNMax ? ["--spec-draft-n-max", String(t)] : [];
  if (caps.supportsMtp) {
    return {
      args: ["--spec-type", "draft-mtp", ...nMax],
      mode: "draft-mtp",
      draftTokens: t,
      reason: `Chained T=${t} MTP draft (requires MTP heads in the GGUF; verified at load time).`,
    };
  }
  if (caps.supportsNgramMod) {
    return {
      args: ["--spec-type", "ngram-mod"],
      mode: "ngram-mod",
      draftTokens: 0,
      reason: "draft-mtp not advertised; ngram-mod self-speculation fallback.",
    };
  }
  return { args: [], mode: "none", draftTokens: 0, reason: "No speculative decoding advertised." };
}

// ─── 4K action vocabulary shortlist + GBNF ─────────────────────────────────────

export const LUMINE_ACTION_VOCAB_SIZE = 4_096 as const;
const ACTION_NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

const DEFAULT_VERBS = [
  "open", "close", "focus", "read", "summarize", "search", "list", "show", "hide", "pin",
  "unpin", "copy", "inspect", "explain", "compare", "preview", "scroll", "zoom", "select", "highlight",
  "remind", "snooze", "dismiss", "confirm", "cancel", "queue", "pause", "resume", "mute", "unmute",
  "translate", "describe", "count", "measure", "locate", "track", "watch", "note", "tag", "rate",
  "draft", "outline", "review", "check", "verify", "test", "profile", "diff", "annotate", "bookmark",
  "archive", "restore", "refresh", "sync", "export", "import", "share", "ask", "answer", "plan",
  "schedule", "estimate", "monitor", "noop",
] as const;

const DEFAULT_OBJECTS = [
  "file", "folder", "tab", "window", "editor", "terminal", "browser", "page", "link", "image",
  "video", "audio", "song", "playlist", "calendar", "event", "task", "todo", "note", "email",
  "message", "chat", "thread", "contact", "repo", "branch", "commit", "issue", "pr", "build",
  "test", "log", "error", "warning", "metric", "chart", "table", "cell", "sheet", "doc",
  "slide", "diagram", "screen", "region", "widget", "panel", "menu", "button", "form", "field",
  "game", "quest", "map", "inventory", "timer", "alarm", "weather", "news", "stock", "device",
  "sensor", "gpu", "memory", "context",
] as const;

/** Deterministic 64 verbs x 64 objects = 4,096 unique action names. */
export function buildDefaultLumineActionVocabulary(): readonly string[] {
  const out: string[] = [];
  for (const v of DEFAULT_VERBS) for (const o of DEFAULT_OBJECTS) out.push(`${v}_${o}`);
  return out;
}

/** Lexical shortlist of the `k` most relevant actions for a request (always includes `noop_context`). */
export function shortlistActions(vocab: readonly string[], query: string, k = 48): readonly string[] {
  const words = new Set(
    query
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 2),
  );
  const scored = vocab.map((action, idx) => {
    const parts = action.split(/[_.-]/);
    let score = 0;
    for (const p of parts) {
      if (words.has(p)) score += 2;
      else if ([...words].some((w) => w.length >= 4 && (p.startsWith(w) || w.startsWith(p)))) score += 1;
    }
    return { action, idx, score };
  });
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const limit = Math.max(2, Math.min(LUMINE_ACTION_VOCAB_SIZE, Math.trunc(k)));
  const picked = scored.slice(0, limit).map((s) => s.action);
  const fallback = vocab.includes("noop_context") ? "noop_context" : null;
  if (fallback && !picked.includes(fallback)) picked[picked.length - 1] = fallback;
  return picked;
}

interface TrieNode {
  terminal: boolean;
  children: Map<string, TrieNode>;
}

function gbnfLiteral(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Trie-compressed GBNF grammar constraining output to exactly
 * `{"action":"<one shortlisted action>","target":"<0..40 safe chars>"}`.
 */
export function buildActionShortlistGrammar(actions: readonly string[]): string {
  const unique = [...new Set(actions)];
  if (unique.length === 0) throw new RangeError("Action shortlist must not be empty.");
  if (unique.length > LUMINE_ACTION_VOCAB_SIZE) {
    throw new RangeError(`Action shortlist exceeds ${LUMINE_ACTION_VOCAB_SIZE} entries.`);
  }
  const root: TrieNode = { terminal: false, children: new Map() };
  for (const a of unique) {
    if (!ACTION_NAME_RE.test(a)) throw new RangeError(`Invalid action name "${a}".`);
    let node = root;
    for (const ch of a) {
      let next = node.children.get(ch);
      if (!next) {
        next = { terminal: false, children: new Map() };
        node.children.set(ch, next);
      }
      node = next;
    }
    node.terminal = true;
  }
  const rules: string[] = [];
  let counter = 0;
  const emit = (node: TrieNode): string => {
    const name = `a${counter++}`;
    const alts: string[] = [];
    for (const [ch, child] of [...node.children.entries()].sort(([x], [y]) => (x < y ? -1 : 1))) {
      let lit = ch;
      let cur = child;
      while (!cur.terminal && cur.children.size === 1) {
        const [[nextCh, nextNode]] = [...cur.children.entries()] as [[string, TrieNode]];
        lit += nextCh;
        cur = nextNode;
      }
      alts.push(cur.children.size === 0 ? gbnfLiteral(lit) : `${gbnfLiteral(lit)} ${emit(cur)}`);
    }
    const body = alts.join(" | ");
    rules.push(node.terminal && alts.length > 0 ? `${name} ::= (${body})?` : `${name} ::= ${body}`);
    return name;
  };
  const top = emit(root);
  return [
    `root ::= "{" ws "\\"action\\"" ws ":" ws "\\"" ${top} "\\"" ws "," ws "\\"target\\"" ws ":" ws "\\"" target "\\"" ws "}"`,
    `ws ::= [ ]?`,
    `target ::= [a-zA-Z0-9 _./-]{0,40}`,
    ...rules,
  ].join("\n");
}

export interface ActionShortlistValidation {
  readonly valid: boolean;
  readonly action: string | null;
  readonly target: string | null;
  readonly error: string | null;
}

/** Strict JSON validator: exactly two string keys, action in the shortlist, bounded safe target. */
export function validateActionShortlistJson(raw: string, shortlist: ReadonlySet<string>): ActionShortlistValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch (err) {
    return { valid: false, action: null, target: null, error: `JSON parse: ${(err as Error).message}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { valid: false, action: null, target: null, error: "Not a JSON object." };
  }
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  if (keys.length !== 2 || keys[0] !== "action" || keys[1] !== "target") {
    return { valid: false, action: null, target: null, error: `Unexpected keys: ${keys.join(",")}` };
  }
  const action = obj["action"];
  const target = obj["target"];
  if (typeof action !== "string" || !shortlist.has(action)) {
    return { valid: false, action: null, target: null, error: "Action outside shortlist." };
  }
  if (typeof target !== "string" || !/^[a-zA-Z0-9 _./-]{0,40}$/.test(target)) {
    return { valid: false, action, target: null, error: "Target outside safe charset/length." };
  }
  return { valid: true, action, target, error: null };
}

// ─── AOT kernel warmup coordinator ─────────────────────────────────────────────

export interface AotWarmupSnapshot {
  readonly warmed: boolean;
  readonly warmupRuns: number;
  readonly lastWarmupMs: number | null;
  readonly coldTtftMs: number | null;
  readonly warmTtftMs: readonly number[];
  readonly lastReason: string | null;
}

/** Runs a 1-token warmup (CUDA graph / kernel JIT / prefix prefill) once, and records TTFTs. */
export class AotWarmupCoordinator {
  private warmed = false;
  private warmupRuns = 0;
  private lastWarmupMs: number | null = null;
  private coldTtftMs: number | null = null;
  private readonly warm: number[] = [];
  private lastReason: string | null = null;
  private inflight: Promise<number> | null = null;

  private readonly run: () => Promise<number>;
  private readonly now: () => number;

  constructor(run: () => Promise<number>, now: () => number = () => performance.now()) {
    this.run = run;
    this.now = now;
  }

  async warmup(reason: string): Promise<number> {
    if (this.inflight) return this.inflight;
    const started = this.now();
    this.inflight = this.run()
      .then((ttft) => {
        this.warmed = true;
        this.warmupRuns += 1;
        this.lastWarmupMs = Number((this.now() - started).toFixed(2));
        this.lastReason = reason.slice(0, 80);
        return ttft;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  recordTurnTtft(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    if (!this.warmed && this.coldTtftMs === null) this.coldTtftMs = Number(ms.toFixed(2));
    else {
      this.warm.push(Number(ms.toFixed(2)));
      if (this.warm.length > 64) this.warm.shift();
    }
  }

  snapshot(): AotWarmupSnapshot {
    return {
      warmed: this.warmed,
      warmupRuns: this.warmupRuns,
      lastWarmupMs: this.lastWarmupMs,
      coldTtftMs: this.coldTtftMs,
      warmTtftMs: [...this.warm],
      lastReason: this.lastReason,
    };
  }
}

// ─── Second Thought idle-window parallel speculation ───────────────────────────

export type SecondThoughtAbortReason = "barge-in" | "vault-locked" | "game-mode" | "mismatch" | "timeout" | "shutdown";

export class SecondThoughtIsolationError extends Error {
  readonly toolName: string;
  readonly sink: IfcSinkClass;

  constructor(toolName: string, sink: IfcSinkClass) {
    super(`Second Thought speculation refused non-read-only tool "${toolName}" (sink ${sink}).`);
    this.name = "SecondThoughtIsolationError";
    this.toolName = toolName;
    this.sink = sink;
  }
}

export interface SpeculationSandbox {
  readonly signal: AbortSignal;
  /** Executes ONLY ShadowIfc `read_only_safe` sinks; every other sink throws and is counted. */
  callTool(name: string, args: unknown): Promise<unknown>;
}

export interface SecondThoughtCandidate {
  readonly id: string;
  readonly predictedInput: string;
}

export interface SecondThoughtTelemetry {
  readonly enabled: boolean;
  readonly rounds: number;
  readonly branchesStarted: number;
  readonly branchesCompleted: number;
  readonly hits: number;
  readonly misses: number;
  readonly aborts: Readonly<Record<SecondThoughtAbortReason, number>>;
  readonly blockedSideEffects: number;
  readonly readOnlyToolCalls: number;
  /** Always 0: no speculative branch can ever commit a write. */
  readonly committedSideEffects: 0;
  readonly lastSavedMs: number | null;
  readonly lastRefusal: string | null;
}

interface PendingBranch {
  readonly candidate: SecondThoughtCandidate;
  readonly controller: AbortController;
  readonly startedAt: number;
  result: string | null;
  readyAt: number | null;
  done: Promise<void>;
}

export function normalizeSpeculationInput(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

function tokenJaccard(a: string, b: string): number {
  const A = new Set(a.split(" ").filter(Boolean));
  const B = new Set(b.split(" ").filter(Boolean));
  if (A.size === 0 && B.size === 0) return 1;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter += 1;
  return inter / (A.size + B.size - inter);
}

export interface SecondThoughtOptions {
  readonly enabled?: boolean;
  readonly minIdleMs?: number;
  readonly maxBranches?: number;
  readonly maxBranchMs?: number;
  readonly matchThreshold?: number;
  readonly isVaultLocked?: () => boolean;
  readonly isGameModeActive?: () => boolean;
  readonly readOnlyExecutor?: (name: string, args: unknown) => Promise<unknown>;
  readonly now?: () => number;
}

export class SecondThoughtController {
  private enabled: boolean;
  private readonly minIdleMs: number;
  private readonly maxBranches: number;
  private readonly maxBranchMs: number;
  private readonly matchThreshold: number;
  private readonly opts: SecondThoughtOptions;
  private readonly now: () => number;
  private pending: PendingBranch[] = [];
  private rounds = 0;
  private branchesStarted = 0;
  private branchesCompleted = 0;
  private hits = 0;
  private misses = 0;
  private blockedSideEffects = 0;
  private readOnlyToolCalls = 0;
  private lastSavedMs: number | null = null;
  private lastRefusal: string | null = null;
  private readonly aborts: Record<SecondThoughtAbortReason, number> = {
    "barge-in": 0,
    "vault-locked": 0,
    "game-mode": 0,
    mismatch: 0,
    timeout: 0,
    shutdown: 0,
  };

  constructor(options: SecondThoughtOptions = {}) {
    this.opts = options;
    this.enabled = options.enabled ?? false;
    this.minIdleMs = Math.max(0, options.minIdleMs ?? 1_200);
    this.maxBranches = Math.max(1, Math.min(4, Math.trunc(options.maxBranches ?? 2)));
    this.maxBranchMs = Math.max(100, options.maxBranchMs ?? 8_000);
    this.matchThreshold = Math.max(0.5, Math.min(1, options.matchThreshold ?? 0.92));
    this.now = options.now ?? (() => performance.now());
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.abortAll("shutdown");
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  private gateRefusal(idleMs: number): string | null {
    if (!this.enabled) return "Second Thought is disabled (opt-in).";
    if (this.opts.isVaultLocked?.() === true) return "Vault is locked.";
    if (this.opts.isGameModeActive?.() === true) return "Game Mode is active.";
    if (idleMs < this.minIdleMs) return `Idle window ${Math.round(idleMs)} ms < ${this.minIdleMs} ms.`;
    return null;
  }

  private makeSandbox(signal: AbortSignal): SpeculationSandbox {
    return {
      signal,
      callTool: async (name: string, args: unknown) => {
        const sink = classifyIfcSink(name, args);
        if (sink !== "read_only_safe" || !this.opts.readOnlyExecutor) {
          this.blockedSideEffects += 1;
          throw new SecondThoughtIsolationError(name, sink);
        }
        if (signal.aborted) throw new Error("Speculative branch aborted.");
        this.readOnlyToolCalls += 1;
        return this.opts.readOnlyExecutor(name, args);
      },
    };
  }

  /**
   * Starts up to `maxBranches` bounded read-only speculative branches for predicted next inputs.
   * Returns immediately after launching; `settle()` awaits completion.
   */
  speculate(input: {
    readonly idleMs: number;
    readonly candidates: readonly SecondThoughtCandidate[];
    readonly run: (candidate: SecondThoughtCandidate, sandbox: SpeculationSandbox) => Promise<string>;
  }): { readonly started: number; readonly refused: string | null } {
    const refusal = this.gateRefusal(input.idleMs);
    if (refusal) {
      this.lastRefusal = refusal;
      return { started: 0, refused: refusal };
    }
    this.abortAll("mismatch", false);
    this.rounds += 1;
    const picks = input.candidates.slice(0, this.maxBranches);
    for (const candidate of picks) {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        if (!controller.signal.aborted) {
          this.aborts.timeout += 1;
          controller.abort();
        }
      }, this.maxBranchMs);
      const branch: PendingBranch = {
        candidate,
        controller,
        startedAt: this.now(),
        result: null,
        readyAt: null,
        done: Promise.resolve(),
      };
      this.branchesStarted += 1;
      branch.done = input
        .run(candidate, this.makeSandbox(controller.signal))
        .then((text) => {
          if (controller.signal.aborted) return;
          branch.result = text;
          branch.readyAt = this.now();
          this.branchesCompleted += 1;
        })
        .catch(() => {
          // Isolation refusals / aborts simply drop the branch.
        })
        .finally(() => clearTimeout(timer));
      this.pending.push(branch);
    }
    return { started: picks.length, refused: null };
  }

  /** Awaits every in-flight speculative branch (used by the idle window and tests). */
  async settle(): Promise<void> {
    await Promise.all(this.pending.map((b) => b.done));
  }

  /**
   * Commits ONLY a completed branch whose predicted input verifiably matches the actual input;
   * otherwise aborts all branches and returns a miss (caller runs the normal sequential path).
   */
  commit(actualInput: string): {
    readonly hit: boolean;
    readonly candidateId: string | null;
    readonly result: string | null;
    readonly similarity: number;
  } {
    if (this.opts.isVaultLocked?.() === true) {
      this.abortAll("vault-locked");
      return { hit: false, candidateId: null, result: null, similarity: 0 };
    }
    if (this.opts.isGameModeActive?.() === true) {
      this.abortAll("game-mode");
      return { hit: false, candidateId: null, result: null, similarity: 0 };
    }
    const norm = normalizeSpeculationInput(actualInput);
    let best: PendingBranch | null = null;
    let bestSim = 0;
    for (const b of this.pending) {
      const sim = tokenJaccard(norm, normalizeSpeculationInput(b.candidate.predictedInput));
      if (sim > bestSim) {
        bestSim = sim;
        best = b;
      }
    }
    if (best && bestSim >= this.matchThreshold && best.result !== null && !best.controller.signal.aborted) {
      const result = best.result;
      const id = best.candidate.id;
      this.lastSavedMs = best.readyAt !== null ? Number((best.readyAt - best.startedAt).toFixed(2)) : null;
      this.hits += 1;
      this.pending = this.pending.filter((b) => b !== best);
      this.abortAll("mismatch", false);
      return { hit: true, candidateId: id, result, similarity: Number(bestSim.toFixed(3)) };
    }
    this.misses += 1;
    this.abortAll("mismatch");
    return { hit: false, candidateId: null, result: null, similarity: Number(bestSim.toFixed(3)) };
  }

  /** Aborts every in-flight/pending speculative branch. */
  abortAll(reason: SecondThoughtAbortReason, count = true): number {
    let n = 0;
    for (const b of this.pending) {
      if (!b.controller.signal.aborted) b.controller.abort();
      n += 1;
    }
    this.pending = [];
    if (count && n > 0) this.aborts[reason] += 1;
    return n;
  }

  snapshot(): SecondThoughtTelemetry {
    return {
      enabled: this.enabled,
      rounds: this.rounds,
      branchesStarted: this.branchesStarted,
      branchesCompleted: this.branchesCompleted,
      hits: this.hits,
      misses: this.misses,
      aborts: { ...this.aborts },
      blockedSideEffects: this.blockedSideEffects,
      readOnlyToolCalls: this.readOnlyToolCalls,
      committedSideEffects: 0,
      lastSavedMs: this.lastSavedMs,
      lastRefusal: this.lastRefusal,
    };
  }
}
