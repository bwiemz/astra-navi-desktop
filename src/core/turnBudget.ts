/**
 * Per-turn time budget (phase 7b). Pure and clock-injected: it never stops a
 * running call, it only declines to START further tool calls once a turn has
 * used up its time, so she can answer with what she has.
 */

import { isQueueTaskId } from "./queueTaskId.ts";
import { withoutUnseen } from "./unseen.ts";

export type TurnBudgetKind = "spoken" | "typed" | "event" | "away";
export type TurnBudgetLimits = Readonly<Record<TurnBudgetKind, number>>;

export const DEFAULT_TURN_BUDGETS: TurnBudgetLimits = {
  spoken: 20_000,
  typed: 120_000,
  event: 30_000,
  away: 600_000,
};

/** How long after her wrap-up reply "carry on" still starts the background job. */
export const OFFER_LAPSE_MS = 120_000;

export type CallVerdict = "go" | "decline" | "stop";

export interface TurnBudget {
  readonly kind: TurnBudgetKind;
  readonly limitMs: number;
  /** The first call starts the clock and always goes ahead. */
  noteCallStarting(tool: string): CallVerdict;
  shouldWrapUp(): boolean;
  pause(): void;
  resume(): void;
  usedMs(): number;
  isStopped(): boolean;
  stoppedAt(): number | null;
  notStarted(): readonly string[];
  onStop(listener: () => void): () => void;
}

export interface TurnBudgetOptions {
  kind: TurnBudgetKind;
  limitMs: number;
  /** Monotonic clock for elapsed time. Defaults to `performance.now`. */
  now?: () => number;
  /** Wall clock for `stoppedAt`. Defaults to `Date.now`. */
  wallNow?: () => number;
}

export function createTurnBudget(o: TurnBudgetOptions): TurnBudget {
  const now = o.now ?? (() => performance.now());
  const wallNow = o.wallNow ?? (() => Date.now());
  const listeners = new Set<() => void>();
  const skipped: string[] = [];
  let started = false;
  let pauseDepth = 0;
  let segmentStart = 0;
  let accumulatedMs = 0;
  let stopped = false;
  let stoppedWall: number | null = null;

  // Each counted interval is clamped at 0 so a monotonic clock that steps
  // backwards can never make the used time negative.
  const segmentMs = (): number => Math.max(0, now() - segmentStart);
  const running = (): boolean => started && pauseDepth === 0;
  const usedMs = (): number => accumulatedMs + (running() ? segmentMs() : 0);

  const markStopped = (): void => {
    stopped = true;
    stoppedWall = wallNow();
  };

  return {
    kind: o.kind,
    limitMs: o.limitMs,
    noteCallStarting(tool) {
      if (!started) {
        started = true;
        segmentStart = now();
        return "go";
      }
      if (stopped) {
        skipped.push(tool);
        for (const listener of [...listeners]) listener();
        return "stop";
      }
      if (usedMs() > o.limitMs) {
        skipped.push(tool);
        markStopped();
        return "decline";
      }
      return "go";
    },
    shouldWrapUp() {
      if (stopped) return true;
      if (started && usedMs() > o.limitMs) {
        markStopped();
        return true;
      }
      return false;
    },
    pause() {
      if (running()) accumulatedMs += segmentMs();
      pauseDepth += 1;
    },
    resume() {
      if (pauseDepth === 0) return;
      pauseDepth -= 1;
      if (pauseDepth === 0) segmentStart = now();
    },
    usedMs,
    isStopped: () => stopped,
    stoppedAt: () => stoppedWall,
    notStarted: () => [...skipped],
    onStop(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** Which budget a message gets, or null for none (queue jobs run unbudgeted). */
export function budgetKindOf(m: {
  event: boolean;
  correction?: boolean;
  spoken: boolean;
  away?: boolean;
  taskId?: string;
}): TurnBudgetKind | null {
  if (isQueueTaskId(m.taskId)) return null;
  if (m.away) return "away";
  if (m.event && !m.correction) return "event";
  return m.spoken ? "spoken" : "typed";
}

export const BUDGET_DECLINE_RESULT =
  "That failed: there is no time left in this reply to start this. Stop using tools now and answer with what you have: say what you found and what you did not get to. Do not end with a question.";

export const BUDGET_WRAP_UP_PROMPT =
  "You are out of time for this reply. Do not call any more tools. Say briefly what you found and what you did not get to. Do not end with a question.";

const NOT_CHECKED_LINE =
  "Your last reply said you had checked or worked something out, but no tool did, so it was not checked. Say plainly that you have not checked it.";

/**
 * What the wrap-up says for a follow-through finding, in words that ask for no tool (the
 * wrap-up offers none). Keyed by the finding; one with no line here folds nothing.
 */
export const WRAP_UP_LINES: Readonly<Partial<Record<string, string>>> = {
  claimed:
    "Your last reply said something was done, but no tool did it, so it has not happened. Say plainly that it has not been done.",
  looked: NOT_CHECKED_LINE,
  unchecked: NOT_CHECKED_LINE,
  stopped:
    "Your last reply said you were about to check or find something, and you did not. Say plainly that you did not get to it.",
  sum: "Your last reply gave a figure without the calculator. Say plainly that the figure is not checked.",
};

export const BUDGET_OFFER_LINE = "Say “carry on” if you want me to finish it in the background.";

export const CARRY_ON_CONFIRMATION =
  "Carrying on in the background. You can watch or cancel it in Background jobs.";

export const CARRY_ON_FAILED = "That failed: I couldn't start it in the background.";

/**
 * At most `max` characters of `text`, counted whole, so that the two halves of an emoji are
 * never parted; a cut one ends in `mark`, which counts toward `max`.
 */
export function cutWhole(text: string, max: number, mark = ""): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, Math.max(0, max - Array.from(mark).length)).join("")}${mark}`;
}

/** `text` on one line, with nothing in it that does not show: as the queue keeps and shows it. */
export function oneLine(text: string): string {
  return withoutUnseen(text, { instead: " " }).replace(/\s+/g, " ").trim();
}

/** The name of the background job "carry on" starts: his words on one line, cut at 80. */
export function carryOnTitle(words: string): string {
  return cutWhole(oneLine(words), 80).trimEnd();
}

/**
 * The background job "carry on" asks for: his words, what was done, and to carry on. Its
 * name is made from his words (`carryOnTitle`) where it is queued.
 */
export interface CarryOnJob {
  /** His words alone: all of the job that the queue may keep, show and tell. */
  words: string;
  /** What the job's turn is given: his words, what was done, and to carry on. */
  task: string;
}

/** Why a job "carry on" started fails after a restart: what his turn gave it was not kept. */
export const CARRY_ON_STOPPED_BY_RESTART =
  "Stopped when the app closed; ask her again to finish it.";

/**
 * The run a restart gives back to a job "carry on" started (its payload says `carryOn`): it
 * fails at once, as the task his turn gave the job was kept in memory only. Without a run the
 * job would show as running for good and hold a slot. Undefined for every other job.
 */
export function carryOnRunAfterRestart(
  payload: Readonly<Record<string, unknown>> | undefined,
): (() => Promise<never>) | undefined {
  if (payload?.["carryOn"] !== true) return undefined;
  return () => Promise.reject(new Error(CARRY_ON_STOPPED_BY_RESTART));
}

/** How a background job "carry on" started ended. */
export interface CarryOnSettled {
  status: "done" | "failed" | "cancelled";
  output?: string;
  error?: string;
  /** The job's run read text from outside (see `AgentJob.readOutsideText`). */
  readOutsideText: boolean;
}

/** What she is told of a background job that has ended. */
export function carryOnReport(title: string, outcome: CarryOnSettled): string {
  const report =
    outcome.status === "done"
      ? `The background job "${title}" is finished. What it found: ${outcome.output || "nothing was said"}`
      : `The background job "${title}" failed: ${outcome.error || "no reason was given"}`;
  return cutWhole(report.replace(/\s+/g, " ").trim(), 300);
}

/** Where the background job "carry on" starts is queued. */
export interface CarryOnQueue {
  /** True while there is a queue to take the job: without one she does not offer. */
  ready(): boolean;
  /**
   * Queues the job and calls `onSettled` once it is done, has failed or was cancelled.
   * Resolves with the job, or null when it could not be queued.
   */
  start(
    job: CarryOnJob,
    onSettled: (outcome: CarryOnSettled) => void,
  ): Promise<{ id: string; title: string } | null>;
}

const CARRY_ON_PHRASES: ReadonlySet<string> = new Set([
  "carry on",
  "keep going",
  "go ahead",
  "continue",
  "finish it",
  "do it",
]);

/**
 * True only for the whole-message phrases the offer names. Bare "yes", "sure"
 * or "ok" never match, so a "yes" to some other question cannot start a job.
 */
export function matchesCarryOn(text: string, herName?: string): boolean {
  let s = text.trim().toLowerCase().replace(/,/g, "").replace(/\s+/g, " ");
  // A loop, not a trailing-run regex: those are tried from every character of the run.
  let end = s.length;
  while (end > 0 && ".! ".includes(s.charAt(end - 1))) end -= 1;
  s = s.slice(0, end);
  s = s.replace(/ (?:please|thanks)$/, "");
  const name = herName?.trim().toLowerCase();
  const prefixes = name ? [`${name} `, "please "] : ["please "];
  // Her name and "please" may come in either order, each at most once.
  for (let pass = 0; pass < 2; pass += 1) {
    const prefix = prefixes.find((p) => s.startsWith(p));
    if (prefix) s = s.slice(prefix.length);
  }
  s = s.replace(/^(?:yes|yeah) /, "");
  return CARRY_ON_PHRASES.has(s);
}
