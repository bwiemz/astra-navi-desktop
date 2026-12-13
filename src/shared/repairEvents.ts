/**
 * Self-repair events shared by the main process and the renderer.
 *
 * No Node imports: the renderer imports this file. The event carries no free
 * text beyond the job id, so nothing a failing part said can reach the UI.
 */

export type RepairTargetKind = "mcp" | "brain" | "voice" | "hearing" | "own-tool";

export type RepairPhase =
  "started" | "attempt" | "fixed" | "worked_around" | "gave_up" | "needs_code_fix" | "cancelled";

export interface RepairChangedEvent {
  jobId: string;
  kind: RepairTargetKind;
  phase: RepairPhase;
  attempt: number;
  maxAttempts: number;
}
