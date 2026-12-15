/**
 * Self-repair events shared by the main process and the renderer.
 *
 * No Node imports: the renderer imports this file. The event carries no free
 * text beyond the job id, so nothing a failing part said can reach the UI.
 */

export type RepairTargetKind = "mcp" | "brain" | "voice" | "hearing" | "own-tool";

export type RepairPhase =
  | "started"
  | "attempt"
  | "fixed"
  | "worked_around"
  | "gave_up"
  | "needs_code_fix"
  | "cancelled"
  /** G23: her built-in engine's hold began or ended; no job, so `jobId` is "". */
  | "engine_hold"
  /**
   * Part 3: one of her code-fix jobs changed (`jobId` is its id, `attempt` its counted tries).
   * The card reads `repair.codeFix.list` again; no notification is shown for it.
   */
  | "code_fix";

/**
 * The Workbench's status line from the moment he presses the Repair log card's Retry until main
 * answers: the answer can take up to a minute (her built-in model leaves the card first).
 */
export const BRAIN_RETRY_WAITING =
  "Asking her daemon to try her brain's server again. This can take up to a minute.";

/** The status line when his answer to a code fix of hers (part 3) did not reach her daemon. */
export const CODE_FIX_NOT_SENT =
  "That didn't reach her daemon. The Repair log shows how it stands.";

export interface RepairChangedEvent {
  jobId: string;
  kind: RepairTargetKind;
  phase: RepairPhase;
  attempt: number;
  maxAttempts: number;
}

/**
 * A job's outcome as the Repair log card names it; "running" while it has none yet. "too_slow" is
 * a brain job that stood down untried because her brain reads too slowly on this processor (G25):
 * nothing was stopped, and its note is no error.
 */
export type RepairOutcomeView =
  "running" | "fixed" | "worked_around" | "gave_up" | "needs_code_fix" | "cancelled" | "too_slow";

/**
 * One job on the Repair log card, prepared in main from journal fields only. Every string but
 * `detail` is fixed wording; the card shows `detail` as text and never as markup.
 */
export interface RepairJobView {
  id: string;
  /** The part, in title form from the shared label table ("Hearing (desktop app)"). */
  label: string;
  outcome: RepairOutcomeView;
  /** Task 5's summary row, e.g. "Hearing (desktop app): fixed at 14:02, 2 tries". */
  summary: string;
  startedAt: number;
  endedAt: number | null;
  tries: number;
  /** One fixed sentence per wait and per try, in order; not numbered. */
  lines: string[];
  /**
   * The first line of what the failing part said (scrubbed by the journal), cut to about 200
   * characters with "…" where anything was left off. The card shows it as "Last error".
   */
  detail?: string;
}

/** The Repair log card's data: the newest jobs of `repair.list`, newest first. */
export interface RepairLogView {
  enabled: boolean;
  safeMode: boolean;
  jobs: RepairJobView[];
  /** Jobs in her repair log older than these, which `astra repairs` lists. */
  older: number;
  /** Her repair log did not answer in time: the card says so and shows no jobs (Minor 3). */
  unavailable?: boolean;
  /** Her repair log could not be read this session: the card says so, and why (Minor 5). */
  historyUnreadable?: boolean;
  /**
   * G23: her built-in engine is standing in for her brain's server, worded in main and shown with
   * a Retry that sends her replies back to the server. Never a path.
   */
  engineHold?: { line: string };
  /** Part 3: her code fixes, from `repair.codeFix.list`; left out when it gave no answer. */
  codeFixes?: CodeFixCardView;
}

/** Where a code-fix job stands (part 3). */
export type CodeFixStateView =
  "queued" | "working" | "ready" | "applied" | "declined" | "gave_up" | "cancelled";

/**
 * One of her code-fix jobs on the Repair log card (part 3), from her code-fix log's fields only.
 * `summary` is fixed wording. `frame`, `detail`, each try's `summary` and everything in `ready`
 * come from her log: the card shows them as text and never as markup.
 */
export interface CodeFixView {
  id: string;
  state: CodeFixStateView;
  /** The card's row, e.g. "Code fix for web search: ready after 2 tries, waiting for your OK". */
  summary: string;
  /** The tool of hers that crashed. */
  tool: string;
  /** Where in her source it crashed, `src/<path>:<line>`. */
  frame: string;
  errorName: string;
  tries: {
    n: number;
    result: "failed" | "passed" | "interrupted" | null;
    stage: "brain" | "isolate" | "patch" | "verify" | null;
    summary: string | null;
  }[];
  /** The tries that count toward `maxAttempts` (since his last Try again). */
  counted: number;
  maxAttempts: number;
  /** The fix waiting for his OK; `digest` is what Apply sends back. */
  ready?: {
    diff: string;
    test: string;
    note: string;
    checks: string[];
    brain: string;
    swallowsError: boolean;
    digest: string;
  };
  /**
   * `inEffect`: the code she runs now holds the fix (this daemon started after it was applied,
   * from source or from a bundle built after it). Left out by a daemon that cannot tell.
   */
  applied?: { branch: string; detachedHead: boolean; inEffect?: boolean };
  /** `inEffect` as for `applied`: the code she runs now is without the fix (T12-288). */
  undone?: { commit: string; inEffect?: boolean };
  detail?: string;
}

/** `repair.codeFix.list`: whether her code fixes run here, and every job, newest first. */
export interface CodeFixList {
  enabled: boolean;
  eligible: boolean;
  /** Why they do not run here, in one plain sentence; left out while they do. */
  reason?: string;
  /** Why queued work is waiting (he is at the PC, say), in one plain sentence. */
  waiting?: string;
  jobs: CodeFixView[];
}

/**
 * One code-fix job as the card draws it: `ready` only while the fix waits for his OK, and the
 * detached-HEAD sentence worded in main.
 */
export interface CodeFixRowView extends CodeFixView {
  detachedNote?: string;
  /** An undone fix on a detached HEAD: the undo, too, is on no branch (spec §5.8, T12-297). */
  detachedUndoneNote?: string;
  /** Her tool in the summary's plain words, e.g. "web search" (T12-298). */
  toolWords: string;
}

/** The Repair log card's code fixes (part 3), built in main from `repair.codeFix.list`. */
export interface CodeFixCardView {
  /** Why her code fixes do not run here (D12): the card says so and draws no code-fix button. */
  off?: string;
  waiting?: string;
  /** Restart now is offered: her daemon runs inside the app, not as a separate daemon. */
  canRestart: boolean;
  jobs: CodeFixRowView[];
}
