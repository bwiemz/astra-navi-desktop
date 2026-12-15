import { createHash } from "node:crypto";
import { z } from "zod";
import type { DetailItem } from "../shared/ipc.ts";
import type { BuildLineage } from "./attention.ts";
import type { EndReason, WatchResultRecord } from "./commitments.ts";

/**
 * When a watched build is worth interrupting for: the core of "only interrupt me if you need me".
 * Pure and clock-injected: the supervisor feeds it results and ticks and applies the effects it
 * returns. Nothing here reads a file, starts a timer or looks at the clock.
 */

/** How long a failure is held, silently, for a retry to fix it. */
export const GRACE_MS = 3 * 60_000;
/** The least time between two failure interruptions for one watch. */
export const MIN_FAILURE_GAP_MS = 30 * 60_000;
/** The last stretch before a deadline the user gave: no grace, and a failure breaks through. */
export const DEADLINE_WINDOW_MS = 15 * 60_000;
/** The least time between two failure interruptions inside that window. */
export const WINDOW_FAILURE_GAP_MS = 5 * 60_000;
/** How long the sources may stay unreadable before she stops claiming to watch. */
export const SOURCE_LOST_MS = 10 * 60_000;

/** The longest failure line she says; a longer one is cut and ends with an ellipsis. */
const MAX_FAILURE_TEXT = 160;
/** How many run keys a watch remembers, as many as its history holds. */
const KNOWN_RUNS = 20;
/** A run of spaces and stops at the end, tried only where such a run starts. */
const TRAILING_STOPS = /(?<![\s.!?])[\s.!?]+$/;

/**
 * How well now suits an interruption. `free`: idle at the desk or talking, and not holding.
 * `busy`: do-not-disturb or deep focus, or held while away. `game`: in a game. `away`: away
 * from the desk, not holding.
 */
export type TellMoment = "free" | "busy" | "game" | "away";

export interface BuildResult {
  /** Epoch ms the build happened. */
  at: number;
  outcome: "failed" | "passed";
  branch: string;
  target: string;
  /** Identity of this run, used as the chain id when it opens a chain. */
  runKey: string;
  source: "editor" | "ubt";
  firstError?: WatchResultRecord["firstError"];
  /** The error as the card shows it (absolute path and root included); never in the record or the words. */
  detail?: DetailItem;
}

export interface PendingTell {
  reason: "failure" | "green_again" | "end" | "source_lost";
  text: string;
  key: string;
  lineage?: BuildLineage;
  errorKey?: string;
  chain?: string;
  /** A failure's card item, told with it; the text above is what every other path uses. */
  detail?: DetailItem;
}

/** Plain JSON values only: the ledger stores it as an opaque record. */
export interface WatchPolicyState {
  status: "watching" | "needs_you";
  /** The open chain id of each branch + target that failed and has not passed since. */
  openChains: Record<string, string>;
  /** When each open chain last failed, for the end line. Missing from states saved earlier. */
  failedAt?: Record<string, number>;
  hold?: { chainKey: string; chain: string; result: BuildResult; until: number };
  pendingTell?: PendingTell;
  /** The failure she interrupted for, until its chain passes. */
  told?: { chain: string; errorKey: string; at: number };
  lastFailureTellAt?: number;
  /** The newest result seen, for the end line. */
  last?: { outcome: "failed" | "passed"; at: number };
  /**
   * The run keys of the results it took, and of the builds already in the logs when it
   * began, newest last: a restart tells a build it missed from one it saw by these.
   */
  knownRuns?: string[];
  /** Chains a failure opened while she was off, put in the digest: their pass is a quiet line. */
  digestedChains?: string[];
  ended?: true;
}

export type PolicyEffect =
  | { kind: "record"; record: WatchResultRecord; lineage: BuildLineage }
  | { kind: "quiet"; text: string; lineage?: BuildLineage }
  | { kind: "tell"; tell: PendingTell; breakThrough?: true }
  /** A standing failure sent to the phone because Captain is away; it counts as the tell. */
  | { kind: "phone"; tell: PendingTell }
  | { kind: "status"; status: "watching" | "needs_you" }
  | { kind: "end"; reason: EndReason };

export interface PolicyWatch {
  id: string;
  projectName: string;
  projectDir: string;
  /** Epoch ms the watch began; lost sources are counted from here until one is first read. */
  startedAt: number;
  endsAt: number;
  /** Set only when the user gave a deadline. */
  deadline?: number;
  graceMs?: number;
}

/** How long a failure is held before it is told: shorter near the end, and none in the window. */
export function graceFor(watch: PolicyWatch, at: number): number {
  const grace = watch.graceMs ?? GRACE_MS;
  if (watch.deadline === undefined) return grace;
  const left = watch.deadline - at;
  if (left <= DEADLINE_WINDOW_MS) return 0;
  return Math.min(grace, Math.floor(left / 10));
}

/** True in the last 15 minutes before a deadline the user gave, until the watch ends. */
export function inDeadlineWindow(watch: PolicyWatch, now: number): boolean {
  return (
    watch.deadline !== undefined && now < watch.endsAt && watch.deadline - now <= DEADLINE_WINDOW_MS
  );
}

export interface PolicyStep {
  state: WatchPolicyState;
  effects: PolicyEffect[];
}

const FirstErrorSchema = z.object({
  file: z.string().optional(),
  line: z.number().optional(),
  phase: z.string().optional(),
  message: z.string(),
});

const DetailItemSchema: z.ZodType<DetailItem> = z.object({
  source: z.enum(["build", "diagnostics", "tests"]),
  file: z.string().optional(),
  line: z.number().optional(),
  column: z.number().optional(),
  text: z.string(),
  severity: z.enum(["error", "warning"]).optional(),
  openPath: z.string().optional(),
  root: z.string().optional(),
  jumpId: z.string().optional(),
});

const OutcomeSchema = z.enum(["failed", "passed"]);

const BuildResultSchema = z.object({
  at: z.number(),
  outcome: OutcomeSchema,
  branch: z.string(),
  target: z.string(),
  runKey: z.string(),
  source: z.enum(["editor", "ubt"]),
  firstError: FirstErrorSchema.optional(),
  detail: DetailItemSchema.optional(),
});

const LineageSchema = z.object({
  workspace: z.string(),
  branch: z.string(),
  target: z.string(),
  run: z.string(),
  outcome: OutcomeSchema,
  sequence: z.number(),
  label: z.string().optional(),
});

const PolicyStateSchema: z.ZodType<WatchPolicyState> = z.object({
  status: z.enum(["watching", "needs_you"]),
  openChains: z.record(z.string(), z.string()),
  failedAt: z.record(z.string(), z.number()).optional(),
  hold: z
    .object({
      chainKey: z.string(),
      chain: z.string(),
      result: BuildResultSchema,
      until: z.number(),
    })
    .optional(),
  pendingTell: z
    .object({
      reason: z.enum(["failure", "green_again", "end", "source_lost"]),
      text: z.string(),
      key: z.string(),
      lineage: LineageSchema.optional(),
      errorKey: z.string().optional(),
      chain: z.string().optional(),
      detail: DetailItemSchema.optional(),
    })
    .optional(),
  told: z.object({ chain: z.string(), errorKey: z.string(), at: z.number() }).optional(),
  lastFailureTellAt: z.number().optional(),
  last: z.object({ outcome: OutcomeSchema, at: z.number() }).optional(),
  knownRuns: z.array(z.string()).optional(),
  digestedChains: z.array(z.string()).optional(),
  ended: z.literal(true).optional(),
});

export function initialPolicyState(): WatchPolicyState {
  return { status: "watching", openChains: {} };
}

/** The state saved in the ledger, or a fresh one when what was saved is not a valid state. */
export function parsePolicyState(raw: unknown): WatchPolicyState {
  const parsed = PolicyStateSchema.safeParse(raw);
  return parsed.success ? parsed.data : initialPolicyState();
}

/**
 * Two failures with the same key are the same error: the file's name, line and message,
 * lowercased. Only the name, because the editor names the file within the project and
 * UnrealBuildTool often by its full path.
 */
export function errorKey(e: BuildResult["firstError"]): string {
  const name = e?.file?.split(/[\\/]/).pop() ?? "";
  return `${name}:${e?.line ?? ""}:${e?.message ?? ""}`.toLowerCase();
}

/** " on <branch>", or nothing when the project is not in a git repository (branch "-"). */
export function onBranch(branch: string): string {
  return branch === "-" ? "" : ` on ${branch}`;
}

/** A result for a watch: it is recorded, and a failure is held for its grace period. */
export function onResult(
  state: WatchPolicyState,
  result: BuildResult,
  watch: PolicyWatch,
): PolicyStep {
  const s = structuredClone(state);
  if (s.ended) return { state: s, effects: [] };
  const chainKey = `${result.branch}\u0000${result.target}`;
  const chain = openChain(s, chainKey) ?? result.runKey;
  const lineage = lineageOf(watch, result, chain);
  const effects: PolicyEffect[] = [{ kind: "record", record: recordOf(result, chain), lineage }];
  takeResult(s, result);

  if (result.outcome === "failed") {
    openFailure(s, chainKey, chain, result);
    s.hold = {
      chainKey,
      chain,
      result: plainResult(result),
      until: result.at + graceFor(watch, result.at),
    };
    // No grace: the failure is waiting to be told in this very step.
    if (graceFor(watch, result.at) === 0) expireHold(s, watch, effects);
    return { state: s, effects };
  }

  s.openChains = Object.fromEntries(
    Object.entries(s.openChains).filter(([key]) => key !== chainKey),
  );
  if (s.failedAt) {
    s.failedAt = Object.fromEntries(Object.entries(s.failedAt).filter(([key]) => key !== chainKey));
  }
  const wasHeld = s.hold?.chainKey === chainKey;
  if (wasHeld) delete s.hold;
  const wasDigested = s.digestedChains?.includes(chainKey) === true;
  if (wasDigested) s.digestedChains = s.digestedChains?.filter((key) => key !== chainKey);

  // She interrupted you for this chain: close the loop she opened. A hold or a waiting failure
  // tell for the same chain goes with it, unsaid. A failure tell waiting for another chain is
  // kept, and so is `needs_you`: "green again" then would be a false all-clear, so this pass
  // becomes a quiet "fixed" line.
  if (s.told?.chain === chain) {
    delete s.told;
    if (s.pendingTell?.reason === "failure" && s.pendingTell.chain !== chain) {
      effects.push({ kind: "quiet", text: fixedText(watch, result), lineage });
      return { state: s, effects };
    }
    s.pendingTell = {
      reason: "green_again",
      text: `The ${watch.projectName} build is green again.`,
      key: `watch:${watch.id}:${chain}:green:${result.at}`,
      lineage,
      chain,
    };
    s.status = "watching";
    effects.push({ kind: "status", status: "watching" });
    return { state: s, effects };
  }

  const wasPending = s.pendingTell?.reason === "failure" && s.pendingTell.chain === chain;
  if (wasPending) {
    delete s.pendingTell;
    // A failure told on another chain still stands.
    if (s.told === undefined) {
      s.status = "watching";
      effects.push({ kind: "status", status: "watching" });
    }
  }
  if (wasHeld || wasPending || wasDigested) {
    effects.push({ kind: "quiet", text: fixedText(watch, result), lineage });
  }
  return { state: s, effects };
}

/**
 * A result that came while she was off, found when she starts again. A pass is like any other
 * (`onResult`), so a failure held or waiting from before that it fixed is never told. A
 * failure is recorded and goes in the digest as one line, never as an interruption: its chain
 * opens with no grace hold and nothing waiting to be told, so a later pass is a quiet "fixed"
 * line. It takes the place of a failure held or waiting on its chain from before; one she
 * told you about stays told.
 */
export function onResumeResult(
  state: WatchPolicyState,
  result: BuildResult,
  watch: PolicyWatch,
): PolicyStep {
  if (result.outcome === "passed") return onResult(state, result, watch);
  const s = structuredClone(state);
  if (s.ended) return { state: s, effects: [] };
  const chainKey = `${result.branch}\u0000${result.target}`;
  const chain = openChain(s, chainKey) ?? result.runKey;
  const lineage = lineageOf(watch, result, chain);
  const effects: PolicyEffect[] = [{ kind: "record", record: recordOf(result, chain), lineage }];
  takeResult(s, result);
  openFailure(s, chainKey, chain, result);
  if (!s.digestedChains?.includes(chainKey)) {
    s.digestedChains = [...(s.digestedChains ?? []), chainKey];
  }
  if (s.hold?.chainKey === chainKey) delete s.hold;
  const tell = s.pendingTell;
  if (tell?.reason === "failure" && tell.chain === chain) {
    delete s.pendingTell;
    if (s.told === undefined) {
      s.status = "watching";
      effects.push({ kind: "status", status: "watching" });
    }
  } else if (
    tell?.reason === "green_again" &&
    `${tell.lineage?.branch}\u0000${tell.lineage?.target}` === chainKey
  ) {
    // Green again is no longer true.
    delete s.pendingTell;
  }
  const text = `The ${watch.projectName} build failed${onBranch(result.branch)} at ${clockTime(result.at)}, while I was off.`;
  effects.push({ kind: "quiet", text, lineage });
  return { state: s, effects };
}

/** Notes a result as the newest, and its run as known. */
function takeResult(s: WatchPolicyState, result: BuildResult): void {
  s.last = { outcome: result.outcome, at: result.at };
  s.knownRuns = [...(s.knownRuns ?? []), result.runKey].slice(-KNOWN_RUNS);
}

function openFailure(
  s: WatchPolicyState,
  chainKey: string,
  chain: string,
  result: BuildResult,
): void {
  s.openChains = { ...s.openChains, [chainKey]: chain };
  s.failedAt = { ...s.failedAt, [chainKey]: result.at };
}

/**
 * Called every re-check and on every attention change. Ends the watch when its time is up or its
 * sources are gone, turns an expired hold into a tell, and tells what is waiting when now is a
 * good moment. In the last 15 minutes before a deadline a failure breaks through a game,
 * do-not-disturb or deep focus; nothing else does. While away with a reachable phone, a standing
 * failure goes to the phone instead (it counts as told); do-not-disturb sends nothing there. Away
 * without a reachable phone, nothing breaks through: it waits for your return.
 */
export function onTick(
  state: WatchPolicyState,
  watch: PolicyWatch,
  ctx: { now: number; moment: TellMoment; phone: boolean; sourceSeenAt: number | null },
): PolicyStep {
  const s = structuredClone(state);
  const effects: PolicyEffect[] = [];
  if (!s.ended) {
    // The end of its time comes first: after a long sleep the sources were last seen long ago
    // too, and the honest reason is that the watch ran out.
    if (ctx.now >= watch.endsAt) {
      endByTime(s, watch, effects);
    } else if (ctx.now - (ctx.sourceSeenAt ?? watch.startedAt) >= SOURCE_LOST_MS) {
      endBySourceLost(s, watch, effects);
    } else if (s.hold && ctx.now >= s.hold.until) {
      expireHold(s, watch, effects);
    }
  }
  const tell = s.pendingTell;
  if (tell) {
    const isFailure = tell.reason === "failure";
    const inWindow = inDeadlineWindow(watch, ctx.now);
    const free = ctx.moment === "free";
    // Away with a reachable phone: a standing failure goes there, whatever the window says.
    const toPhone = isFailure && ctx.moment === "away" && ctx.phone;
    // Only a failure in the window breaks through a moment that is not free, and never an empty
    // desk: away without a reachable phone, it waits for your return.
    const breakThrough = !free && !toPhone && isFailure && inWindow && ctx.moment !== "away";
    if (free || breakThrough || toPhone) {
      const gap = inWindow ? WINDOW_FAILURE_GAP_MS : MIN_FAILURE_GAP_MS;
      const gapPassed = s.lastFailureTellAt === undefined || ctx.now - s.lastFailureTellAt >= gap;
      if (!isFailure || gapPassed) {
        delete s.pendingTell;
        if (toPhone) effects.push({ kind: "phone", tell });
        else
          effects.push(
            breakThrough ? { kind: "tell", tell, breakThrough: true } : { kind: "tell", tell },
          );
        if (isFailure) {
          s.told = { chain: tell.chain ?? "", errorKey: tell.errorKey ?? "", at: ctx.now };
          s.lastFailureTellAt = ctx.now;
        }
      }
    }
  }
  return { state: s, effects };
}

/** A cancel you asked for is confirmed in reply, so nothing is said, now or later. */
export function cancelled(
  state: WatchPolicyState,
  // Kept for the same shape as onResult and onTick; a cancel needs nothing from the watch.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  watch: PolicyWatch,
): PolicyStep {
  const s = structuredClone(state);
  delete s.pendingTell;
  delete s.hold;
  if (state.ended) return { state: s, effects: [] };
  s.ended = true;
  return { state: s, effects: [{ kind: "end", reason: "cancelled" }] };
}

function endByTime(s: WatchPolicyState, watch: PolicyWatch, effects: PolicyEffect[]): void {
  const hasDeadline = watch.deadline !== undefined;
  // A failure in its grace stands too: no later run will be seen to fix it.
  const failureStanding = s.status === "needs_you" || s.hold !== undefined;
  const text = endText(watch, s);
  s.ended = true;
  delete s.hold;
  effects.push({ kind: "end", reason: hasDeadline ? "deadline" : "lifetime" });
  if (failureStanding || hasDeadline) {
    // Replaces a waiting failure tell: the end line already says the last build failed.
    s.pendingTell = { reason: "end", text, key: `watch:${watch.id}:end` };
  } else {
    effects.push({ kind: "quiet", text });
  }
}

function endBySourceLost(s: WatchPolicyState, watch: PolicyWatch, effects: PolicyEffect[]): void {
  s.ended = true;
  delete s.hold;
  effects.push({ kind: "end", reason: "source_lost" });
  s.pendingTell = {
    reason: "source_lost",
    text: `I've stopped watching the ${watch.projectName} build: I can't read its logs any more.`,
    key: `watch:${watch.id}:lost`,
  };
}

function expireHold(s: WatchPolicyState, watch: PolicyWatch, effects: PolicyEffect[]): void {
  if (!s.hold) return;
  const { result, chain } = s.hold;
  delete s.hold;
  const key = errorKey(result.firstError);
  const lineage = lineageOf(watch, result, chain);
  if (s.told?.errorKey === key) {
    // The build is back to the error she told you about, so a different error still waiting
    // for this chain is stale. Status stays `needs_you`.
    if (s.pendingTell?.reason === "failure" && s.pendingTell.chain === chain) {
      delete s.pendingTell;
    }
    effects.push({
      kind: "quiet",
      text: `The ${watch.projectName} build failed again with the same error.`,
      lineage,
    });
    return;
  }
  s.pendingTell = {
    reason: "failure",
    text: failureText(watch, result),
    // The result's time keeps an error that comes back from reusing an earlier tell's key,
    // which would be suppressed as a repeat. Initiative keeps told keys for good, so the
    // error is in it as a short hash, never as the compiler's words.
    key: `watch:${watch.id}:${chain}:${shortHash(key)}:${result.at}`,
    lineage,
    errorKey: key,
    chain,
    ...(result.detail ? { detail: result.detail } : {}),
  };
  s.status = "needs_you";
  effects.push({ kind: "status", status: "needs_you" });
}

function openChain(s: WatchPolicyState, chainKey: string): string | undefined {
  return Object.hasOwn(s.openChains, chainKey) ? s.openChains[chainKey] : undefined;
}

function lineageOf(watch: PolicyWatch, result: BuildResult, chain: string): BuildLineage {
  return {
    workspace: watch.projectDir,
    branch: result.branch,
    target: result.target,
    run: chain,
    outcome: result.outcome,
    sequence: result.at,
  };
}

function plainError(
  e: NonNullable<BuildResult["firstError"]>,
): NonNullable<BuildResult["firstError"]> {
  return {
    ...(e.file !== undefined ? { file: e.file } : {}),
    ...(e.line !== undefined ? { line: e.line } : {}),
    ...(e.phase !== undefined ? { phase: e.phase } : {}),
    message: e.message,
  };
}

/** A copy holding only the result's own fields, none of them undefined, so it saves as JSON. */
function plainResult(result: BuildResult): BuildResult {
  const { at, outcome, branch, target, runKey, source, firstError, detail } = result;
  return {
    at,
    outcome,
    branch,
    target,
    runKey,
    source,
    ...(firstError ? { firstError: plainError(firstError) } : {}),
    ...(detail ? { detail } : {}),
  };
}

function recordOf(result: BuildResult, chain: string): WatchResultRecord {
  return {
    at: new Date(result.at).toISOString(),
    outcome: result.outcome,
    branch: result.branch,
    run: chain,
    source: result.source,
    ...(result.firstError ? { firstError: plainError(result.firstError) } : {}),
  };
}

/** "Foo.cpp:12: message", with only the parts the error has. */
function errorDetail(e: BuildResult["firstError"]): string {
  if (!e) return "";
  const message = e.message.replace(/\s+/g, " ").trim().replace(TRAILING_STOPS, "");
  const where = e.file ? (e.line !== undefined ? `${e.file}:${e.line}` : e.file) : "";
  return [where, message].filter((part) => part !== "").join(": ");
}

function fixedText(watch: PolicyWatch, result: BuildResult): string {
  return `${watch.projectName}: a failed build${onBranch(result.branch)} was fixed by a later run.`;
}

function failureText(watch: PolicyWatch, result: BuildResult): string {
  const detail = errorDetail(result.firstError);
  const sentence = `The ${watch.projectName} build failed${onBranch(result.branch)}${detail ? `: ${detail}` : ""}.`;
  return sentence.length > MAX_FAILURE_TEXT
    ? `${sentence.slice(0, MAX_FAILURE_TEXT - 1)}…`
    : sentence;
}

function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

/**
 * While any chain is open a failure still stands, whatever the newest result was: the end
 * line says so, with the newest failure among the open chains.
 */
function endText(watch: PolicyWatch, s: WatchPolicyState): string {
  const stopped = `I've stopped watching the ${watch.projectName} build.`;
  const open = Object.keys(s.openChains);
  if (open.length > 0) {
    const times = open.flatMap((key) => {
      const at = s.failedAt && Object.hasOwn(s.failedAt, key) ? s.failedAt[key] : undefined;
      return at === undefined ? [] : [at];
    });
    // A state saved before failure times were kept: its newest result, if that failed.
    if (times.length === 0 && s.last?.outcome === "failed") times.push(s.last.at);
    return times.length > 0
      ? `${stopped} It was still failing at ${clockTime(Math.max(...times))}.`
      : `${stopped} It was still failing.`;
  }
  return s.last
    ? `${stopped} The last build ${s.last.outcome} at ${clockTime(s.last.at)}.`
    : `${stopped} No build ran while I watched.`;
}

function shortHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}
