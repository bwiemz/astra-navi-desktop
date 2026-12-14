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
  | "engine_hold";

/**
 * The Workbench's status line from the moment he presses the Repair log card's Retry until main
 * answers: the answer can take up to a minute (her built-in model leaves the card first).
 */
export const BRAIN_RETRY_WAITING =
  "Asking her daemon to try her brain's server again. This can take up to a minute.";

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
}
