import type { QuestionFacts } from "../../shared/questionFacts.ts";
import type { EncryptedStore } from "../encryptedStore.ts";

/**
 * Pure type definitions for durable multi-step missions (`src/core/missionPlan.ts`).
 */

export type StepState =
  /** Not reached yet. */
  | "waiting"
  /** Put to the user; nothing runs until they answer. */
  | "asking"
  | "running"
  | "done"
  /** Not actually executed (e.g. skipped by guard, dry-run, or already-settled check). */
  | "skipped"
  /** Ran and did not work, with no tries left. */
  | "failed"
  /** The user said no to it, or the rules do not allow it at all. */
  | "refused"
  /** She was closed while it ran: how far it got is not known. */
  | "interrupted";

export interface MissionArtifact {
  id: string;
  name: string;
  kind: "output" | "file";
  /** Filename relative to this mission's artifact folder. Never holds directory separators. */
  file: string;
  bytes: number;
  savedAt: string;
  /** Short, secret-masked single-line preview. */
  preview: string;
}

export type MissionWakeTrigger =
  | { kind: "cron"; expression: string; repeat: boolean }
  | { kind: "standing_order"; orderId: string; orderTitle?: string }
  | { kind: "idle_gpu"; maxBusyPercent: number };

export interface MissionThreadEntry {
  id: string;
  at: string;
  by: AnsweredFrom | { from: "mission" };
  kind: "note" | "step" | "approval" | "state";
  text: string;
}

export type MissionStepKind = "shell" | "browser" | "ide" | "mcp" | "operate";
export type StructuredToolStepKind = Exclude<MissionStepKind, "shell">;

/** Structured non-shell tool invocation executed by an adaptive hybrid mission step (`O-5`). */
export interface MissionToolCall {
  kind: StructuredToolStepKind;
  /** Tool or action name (e.g. "click", "navigate", "diagnostics", "mcp:github.list_prs", "press"). */
  tool: string;
  /** Primitive JSON-safe arguments (no prototype keys, no invisible characters). */
  args: Record<string, string | number | boolean>;
}

/**
 * Bounded (`<= 2` per step) LLM recovery proposal generated when a mission step fails (`O-5`).
 * Stored strictly as a pending proposal while the mission stays `"blocked"` — NEVER auto-applied
 * or retried until the human explicitly approves it.
 */
export interface MissionRecoveryProposal {
  id: string;
  stepIndex: number;
  /** 1-based recovery proposal count for this step (hard-capped at `MAX_RECOVERY_PROPOSALS = 2`). */
  attempt: number;
  createdAt: string;
  failureReason: string;
  rationale: string;
  /** Proposed revised step payload awaiting explicit human approval. */
  proposed: {
    kind: MissionStepKind;
    command: string;
    toolCall?: MissionToolCall;
  };
  /** Human-readable before/after diff shown in the approval prompt. */
  diff: string;
  status: "pending" | "approved" | "rejected";
  decidedAt?: string;
  decidedBy?: AnsweredFrom;
}

export interface MissionRecoveryProposalInput {
  rationale: string;
  kind?: MissionStepKind;
  command?: string;
  toolCall?: MissionToolCall;
  tool?: string;
  args?: Record<string, string | number | boolean>;
}

export interface PinnedMissionStepView {
  title: string;
  where: string;
  kind?: MissionStepKind;
  command: string;
  toolCall?: MissionToolCall;
  state: StepState;
  tried: number;
  retries: number;
  outputPreview: string;
  artifacts: Omit<MissionArtifact, "file">[];
  finishedAt: string | null;
  pendingRecovery?: {
    id: string;
    attempt: number;
    rationale: string;
    diff: string;
    status: "pending" | "approved" | "rejected";
  } | null;
}

export interface PinnedMissionView {
  id: string;
  title: string;
  goal: string;
  state: MissionState;
  wake: string | null;
  notBefore: string | null;
  note: string | null;
  runs: number;
  createdAt: string;
  finishedAt: string | null;
  steps: PinnedMissionStepView[];
  thread: MissionThreadEntry[];
}

export interface MissionStep {
  /** What the step is for, in a few words, as shown to the user. */
  title: string;
  /** "here", or the id of one of the user's machines. */
  where: string;
  /** The machine's name when the plan was made, for showing. */
  whereName: string;
  /** Execution surface: `"shell"` (default) or structured tool step (`browser`/`ide`/`mcp`/`operate`). */
  kind?: MissionStepKind;
  command: string;
  /** Structured tool invocation when `kind !== "shell"` (`O-5`). */
  toolCall?: MissionToolCall;
  state: StepState;
  /** How many times it may be tried again after failing. */
  retries: number;
  tried: number;
  /** Number of LLM recovery proposals already generated for this step (hard cap `<= 2`). */
  recoveryAttempts?: number;
  /** Pending human-approval recovery proposal when the mission is blocked on this step (`O-5`). */
  pendingRecovery?: MissionRecoveryProposal | null;
  /** The end of what it printed the last time it ran. */
  output: string;
  /**
   * The user's yes to it: when, where it was given, and what exactly it was a yes to
   * (see `MissionDeps.fingerprint`). Kept as a record once the step is done; before
   * that it holds only while she stays open and the step stays what was shown.
   */
  approved: { at: string; by: AnsweredFrom; print: string } | null;
  finishedAt: string | null;
  /** Saved step outputs or named files stored safely on disk. */
  artifacts?: MissionArtifact[];
}

/**
 * Where an answer was given. A device names itself, so its name is kept apart from the
 * kind: no name a device chooses can make its answer read as one given at the PC.
 */
export type AnsweredFrom = { from: "pc" } | { from: "device"; name: string };

/**
 * What asking the board to cancel a mission came to. Only `cancelled` means this request
 * stopped it; a caller must never read any other outcome as "it stopped".
 * - `cancelled`: stopped for good now, and written down.
 * - `already_cancelled`: it had been cancelled before; nothing was changed.
 * - `already_finished`: it had completed; there was nothing left to stop.
 * - `missing`: the board has no mission with that id.
 * - `failed`: what was running was halted, but the cancel could not be written down, so it
 *   is not certain to stay cancelled. Asking again tries to write it down again.
 */
export type MissionCancelOutcome =
  "cancelled" | "already_cancelled" | "already_finished" | "missing" | "failed";

export type MissionState =
  /** Made, and waiting for its time or for the card. */
  | "planned"
  /** A step is before the user. */
  | "awaiting_approval"
  | "running"
  /** Stopped at a step that failed, was refused or was interrupted. It can be resumed or cancelled. */
  | "blocked"
  | "completed"
  | "cancelled";

export interface DurableMission {
  id: string;
  title: string;
  /** What it is for, in the user's or her words. */
  goal: string;
  createdAt: string;
  state: MissionState;
  steps: MissionStep[];
  /** Not to begin before this time. */
  notBefore: string | null;
  /** Hold between steps while a game has the graphics card. */
  yieldToGames: boolean;
  /** Why it stopped, in words for the user, when it is blocked. */
  note: string | null;
  finishedAt: string | null;
  /** Optional wake condition: cron schedule, standing order event, or idle GPU window. */
  wake?: MissionWakeTrigger | null;
  /** False while waiting for an external wake event such as a standing_order match. */
  wakeMet?: boolean;
  /** How many full cycles have completed (greater than 1 for repeating cron missions). */
  runs?: number;
  /** Explicitly pinned at the PC to share ONLY this mission's thread with paired devices. */
  pinnedToDevices?: boolean;
  /**
   * Recorded when an idle/scheduled mission was paused automatically by "Hands off the controls"
   * so disabling Hands-Off restores it cleanly without auto-resuming interrupted running steps.
   */
  pausedByHandsOff?: {
    previousState: "planned" | "awaiting_approval";
    pausedAt: string;
  } | null;
  /** Checkpointed timeline of step progress, approvals, and user steering notes. */
  thread?: MissionThreadEntry[];
}

export interface PlannedStep {
  title: string;
  where?: string;
  /** Defaults to `"shell"`. Use `"browser" | "ide" | "mcp" | "operate"` for structured tool steps (`O-5`). */
  kind?: MissionStepKind;
  /** Required for `"shell"` steps; optional summary override for structured tool steps. */
  command?: string;
  /** Structured tool invocation for non-shell steps (`browser`, `ide`, `mcp`, `operate`). */
  toolCall?: MissionToolCall;
  /** Shorthand tool name when `kind` is `"browser" | "ide" | "mcp" | "operate"`. */
  tool?: string;
  /** Shorthand structured arguments when `kind` is `"browser" | "ide" | "mcp" | "operate"`. */
  args?: Record<string, string | number | boolean>;
  retries?: number;
}

export interface MissionRequest {
  title: string;
  goal?: string;
  steps: readonly PlannedStep[];
  /** An ISO time before which it does not begin. */
  notBefore?: string | null;
  yieldToGames?: boolean;
  wake?: MissionWakeTrigger | null;
  /** Explicit parsing error when conflicting wake options were given. */
  wakeError?: string;
  pinnedToDevices?: boolean;
}

/** One of the user's machines, as far as a plan needs to know it. */
export interface MissionMachine {
  id: string;
  name: string;
}

/** What the rules say about a step before it may run. */
export type StepVerdict =
  | { decision: "allow" }
  /** To be put to the user. `sensitive` ones are asked at the PC only. */
  | { decision: "ask"; sensitive: boolean; reason: string }
  | { decision: "refuse"; reason: string };

export interface StepResult {
  ok: boolean;
  output: string;
  /** True when the step was intentionally not executed; persisted as `"skipped"`, never `"done"`. */
  skipped?: boolean;
  /** Optional extra step artifacts returned alongside stdout/stderr. */
  artifacts?: { name: string; content: string }[];
}

/** A step that is waiting for the user's yes or no. */
export interface StepQuestion {
  mission: DurableMission;
  index: number;
  step: MissionStep;
  sensitive: boolean;
  reason: string;
  /** Worked out before the question is put; without them the card says it cannot tell. */
  facts?: QuestionFacts;
}

export interface MissionDeps {
  /** Where the missions are written down. */
  file: string;
  /** Directory where step artifacts are kept. Defaults to sibling `mission-artifacts`. */
  artifactsDir?: string;
  /**
   * With a store the missions are kept sealed (`missions.enc`), and so is each step's
   * output, as a file of the store's own (`sealedArtifactName`) instead of in `artifactsDir`.
   */
  encryptedStore?: EncryptedStore;
  now?(): Date;
  /** What the rules say about this step right now. Must not run anything. */
  judge(step: MissionStep): Promise<StepVerdict>;
  /**
   * What a yes to this step is a yes to, as it stands now: its command, where it runs,
   * and for another machine the address and account behind the name. A yes given to
   * one such text does not carry over to a different one.
   */
  fingerprint(step: MissionStep): string;
  /** Runs a step's command where it belongs. Never throws: a failure is a result. */
  run(step: MissionStep, signal: AbortSignal): Promise<StepResult>;
  /**
   * Puts a step to the user and resolves with their answer and where it was given.
   * It may take hours. Rejecting, or resolving after `signal` is aborted, counts as
   * no answer: the step stays asked.
   */
  ask(question: StepQuestion, signal: AbortSignal): Promise<{ allowed: boolean; by: AnsweredFrom }>;
  /** True while a game has the graphics card. */
  gameOn?(): boolean;
  /** True while "Hands off the controls" is active (prevents scheduled missions from firing). */
  handsOff?(): boolean;
  /** Current GPU utilization percentage (0-100) for `idle_gpu` wake triggers, or null. */
  gpuBusy?(): Promise<number | null>;
  /** Something the user should hear about: a mission finished, or stopped and why. */
  tell(mission: DurableMission, what: string): void;
  /** Something about a task changed and is written down: a page that shows tasks reads again. */
  onSaved?(): void;
  /** Called whenever the device-pinned mission changes (pin, unpin, progress, steer). */
  onChanged?(pinned: PinnedMissionView | null): void;
  /** Called whenever pending recovery proposals for a mission are cleared by cancel, resume, or rollback. */
  onRecoveryCleared?(missionId: string, reason: "cancelled" | "resumed" | "rolled_back"): void;
  /** Called when a user steering note is added to a mission thread. */
  onSteered?(mission: DurableMission, entry: MissionThreadEntry): void;
  /** How long to wait before looking again when a mission is held (a time not yet come, a game). */
  lookAgainMs?: number;
  /** How long to wait before trying a failed step again. */
  retryAfterMs?: number;
  /**
   * Optional bounded (`<= 2` attempts per step) LLM recovery proposer invoked when a step fails
   * after exhausting retries (`O-5`). The returned revision is stored as a pending proposal while
   * the mission remains `blocked` until the human explicitly approves it.
   */
  proposeRecovery?(
    ctx: {
      mission: DurableMission;
      stepIndex: number;
      step: MissionStep;
      failureReason: string;
      attempt: number;
      maxAttempts: number;
    },
    signal: AbortSignal,
  ): Promise<MissionRecoveryProposalInput | null>;
}
