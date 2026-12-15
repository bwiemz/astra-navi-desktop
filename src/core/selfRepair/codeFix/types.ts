/** Shared types for her own-code fixes. Each task of the plan adds its types here. */
import type { ErrorName } from "../signature.ts";
import type { CheckName } from "./checks.ts";

/** The commit a fix is built on; `branch: null` means HEAD was detached. */
export type BaseStamp = { commit: string; branch: string | null };

/** Where code fixes run: the checkout, the commit it was at, and the node that matches CI. */
export type CodeFixEnv = { checkoutRoot: string; base: BaseStamp; nodeBinary: string };

/** What a crash in one of her own tools left behind; `message` is outside text and is never trusted. */
export type CodeFault = {
  tool: string;
  errorName: ErrorName;
  topFrame: string;
  callers: string[];
  message?: string;
  base: BaseStamp;
  recordedAt: number;
};

/** The stage a try failed at. */
export type TryStage = "brain" | "isolate" | "patch" | "verify";

/**
 * The brain her code fixes ask. Each call gets one JSON answer under the call's schema, token cap
 * and signal. It lives here, not in tryRunner.ts, so the brain host need not import the try.
 */
export interface FixBrain {
  readonly label: string;
  ask(req: {
    system: string;
    user: string;
    schema: Record<string, unknown>;
    maxTokens: number;
    signal: AbortSignal;
    /** Sampling temperature; 0 when left out. Later tries of a job ask warmer (R58). */
    temperature?: number;
    /**
     * Sampling seed, a whole number from 0 to 2^32 - 1, new for every try (R61). Left out, the
     * brain's own. Never journaled.
     */
    seed?: number;
  }): Promise<string>;
  stop(): Promise<void>;
}

/**
 * A try that passed every check. `patch` is `git diff --cached` from `base` and holds the `src/`
 * change and the new test; `digest` is the hex SHA-256 of `patch`. `files` are the changed `src/`
 * paths (the test is not one of them), and `checks` the checks that ran and passed.
 */
export type ReadyFix = {
  base: BaseStamp;
  patch: string;
  digest: string;
  testPath: string;
  test: string;
  note: string;
  checks: CheckName[];
  brain: string;
  swallowsError: boolean;
  files: string[];
};

export type CodeFixState =
  "queued" | "working" | "ready" | "applied" | "declined" | "gave_up" | "cancelled";

export type CodeFixTry = {
  n: number;
  brain: string;
  /** A re-made fix replayed on a moved base (R30): no brain was asked, and it is not counted (I1). */
  replay: boolean;
  startedAt: number;
  /** Null while the try runs, and for a try cut off by a restart (no end record exists). */
  endedAt: number | null;
  /** Null only while the try is live in this process. */
  result: "failed" | "passed" | "interrupted" | null;
  stage: TryStage | null;
  summary: string | null;
};

/** The folded view of one code-fix job, as the service and the card read it. */
export type CodeFixJob = {
  id: string;
  fault: CodeFault;
  /** `fault.base` until a re-make moves it. */
  base: BaseStamp;
  state: CodeFixState;
  tries: CodeFixTry[];
  /** How many later faults of the same kind joined this job; the first fault is not counted. */
  joined: number;
  ready: ReadyFix | null;
  /**
   * The ready fix a re-make replays on the moved base (R30). Set by `cf-remake`; cleared by the
   * first try after it that reaches a verdict, by `cf-ready`, `cf-try-again` and `cf-ended`. An
   * interrupted replay keeps it, so it is retried as a replay.
   */
  remake: ReadyFix | null;
  /** His OK, applied: `at` is when (the `cf-applied` record's time), so a start can tell it ran. */
  applied: { commit: string; branch: string; detachedHead: boolean; at: number } | null;
  /** His Undo: `at` is when (the `cf-undone` record's time), so a start can tell it ran (T12-288). */
  undone: { commit: string; at: number } | null;
  told: boolean;
  detail: string | null;
  createdAt: number;
  endedAt: number | null;
  /**
   * Index into `tries` where the count for the try limit starts: a "Try again" starts it afresh.
   * 0 until then.
   */
  countFrom: number;
};
