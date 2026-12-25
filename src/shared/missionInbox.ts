import type { QuestionFacts } from "./questionFacts.ts";

/**
 * Shared types for the unified Mission Inbox across desktop Mission Control,
 * CLI, voice fast-path, and Pocket Astra phone Station.
 *
 * Every surface binds to the exact same `lastActionableTaskId` so
 * "Where were we?", "stop that", and "undo that" always act on the same task.
 */

export type MissionInboxStatus =
  | "running"
  | "waiting_decision"
  | "paused"
  | "completed"
  | "stopped"
  | "undone"
  | "failed";

export type MissionInboxSource = "desktop" | "phone" | "voice" | "cli" | "mission";

export interface MissionInboxObjective {
  taskId: string;
  missionId?: string;
  title: string;
  summary: string;
  status: MissionInboxStatus;
  progress: string;
  updatedAt: string;
}

/** Explicitly verified outcome — kept strictly separate from drafted/unverified artifacts. */
export interface MissionInboxVerifiedOutcome {
  id: string;
  taskId: string;
  label: string;
  detail: string;
  verifiedAt: string;
  artifactPath?: string;
}

/** Drafted or unverified work — never reported as verified in `verifiedOutcomes`. */
export interface MissionInboxDraftOutcome {
  id: string;
  taskId: string;
  label: string;
  detail: string;
  createdAt: string;
}

export const MAX_HYBRID_RECOVERY_ATTEMPTS = 2;

export type HybridRecoveryStatus = "pending" | "approved" | "denied" | "expired";

/**
 * Structured Phase 2 MissionBoard recovery proposal emitted when a mission step fails
 * and a bounded revised step (<= 2 attempts max) requires explicit human approval.
 */
export interface HybridRecoveryProposal {
  proposalId: string;
  missionId: string;
  taskId: string;
  stepNumber: number;
  totalSteps: number;
  failedStepTitle: string;
  failureReason: string;
  proposedStepTitle: string;
  proposedToolName: string;
  proposedCommandPreview: string;
  recoveryAttempt: 1 | 2;
  maxAttempts: number;
  sensitive: boolean;
  pcOnly: boolean;
  approvalId?: string;
  /** What the checker says about the proposed step, added for the screen that asks. */
  facts?: QuestionFacts;
  status: HybridRecoveryStatus;
  createdAt: string;
  resolvedAt?: string;
  resolvedVia?: string;
}

/**
 * Minimal Bearer-only owner summary safe for background Android/Wear polling:
 * strictly non-secret titles, step number, attempt counter, and pcOnly flag
 * (zero failureReason, tool details, or command-line prose without X-Session).
 */
export interface HybridRecoverySummary {
  proposalId: string;
  stepNumber: number;
  totalSteps: number;
  failedStepTitle: string;
  proposedStepTitle: string;
  recoveryAttempt: 1 | 2;
  maxAttempts: number;
  pcOnly: boolean;
}

export type MissionInboxDecisionKind = "approval" | "clarification" | "review";

export interface MissionInboxDecision {
  id: string;
  taskId: string;
  kind: MissionInboxDecisionKind;
  prompt: string;
  options: string[];
  approvalId?: string;
  proposalId?: string;
  pcOnly?: boolean;
  sensitive?: boolean;
  createdAt: string;
  resolvedAt?: string;
  resolution?: string;
}

export interface MissionInboxItem {
  taskId: string;
  missionId?: string;
  title: string;
  summary: string;
  status: MissionInboxStatus;
  progress: string;
  /** `snapshotUndo` snapshot IDs bound to this task, oldest first (undone in reverse order). */
  snapshotIds: string[];
  verifiedOutcomes: MissionInboxVerifiedOutcome[];
  draftOutcomes: MissionInboxDraftOutcome[];
  nextDecision: MissionInboxDecision | null;
  source: MissionInboxSource;
  createdAt: string;
  updatedAt: string;
  stoppedAt?: string;
  undoneAt?: string;
  lastUndoSummary?: string;
}

export interface MissionInboxSnapshot {
  version: 1;
  activeObjective: MissionInboxObjective | null;
  verifiedOutcomes: MissionInboxVerifiedOutcome[];
  nextDecision: MissionInboxDecision | null;
  recoveryProposals?: HybridRecoveryProposal[];
  items: MissionInboxItem[];
  lastActionableTaskId: string | null;
  updatedAt: string;
}

export interface WhereWereWeReport {
  taskId: string | null;
  objective: MissionInboxObjective | null;
  verified: MissionInboxVerifiedOutcome[];
  nextDecision: MissionInboxDecision | null;
  spokenSummary: string;
}

export type MissionInboxActionKind =
  | "where_were_we"
  | "stop"
  | "undo"
  | "decide"
  | "decide_recovery";

export interface MissionInboxActRequest {
  action: MissionInboxActionKind;
  taskId?: string;
  decisionId?: string;
  proposalId?: string;
  allow?: boolean;
  option?: string;
}

export interface MissionInboxUndoReport {
  snapshotIds: string[];
  restoredPaths: string[];
  removedPaths: string[];
  skippedPaths: { path: string; reason: string }[];
  error?: string;
}

/**
 * What a "stop" came to for the bound task. `stopped`, `already_stopped` and
 * `nothing_running` (the board held nothing left to cancel) leave it marked stopped;
 * `unconfirmed` keeps its real status and says so.
 */
export type MissionInboxStopOutcome =
  "stopped" | "already_stopped" | "already_finished" | "nothing_running" | "unconfirmed";

export interface MissionInboxActResult {
  ok: boolean;
  action: MissionInboxActionKind;
  taskId: string | null;
  message: string;
  /** Set on a "stop" that found a task: what the stop came to. */
  stopOutcome?: MissionInboxStopOutcome;
  /** Optional machine-readable error message when `ok === false`. */
  error?: string;
  /** Optional HTTP status hint (e.g. `403`, `409`, `503`) when `ok === false`. */
  statusCode?: number;
  whereWereWe?: WhereWereWeReport;
  snapshot: MissionInboxSnapshot;
  undo?: MissionInboxUndoReport;
  decisionResolved?: {
    decisionId: string;
    allowed?: boolean;
    option?: string;
  };
  recoveryResolved?: {
    proposalId: string;
    allowed: boolean;
    status: HybridRecoveryStatus;
    via?: string;
    proposal: HybridRecoveryProposal;
  };
}

export function emptyMissionInboxSnapshot(nowIso = new Date().toISOString()): MissionInboxSnapshot {
  return {
    version: 1,
    activeObjective: null,
    verifiedOutcomes: [],
    nextDecision: null,
    recoveryProposals: [],
    items: [],
    lastActionableTaskId: null,
    updatedAt: nowIso,
  };
}
