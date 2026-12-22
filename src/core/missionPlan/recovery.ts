import { randomBytes } from "node:crypto";
import { withoutSecrets } from "../secrets.ts";
import {
  MAX_COMMAND_CHARS,
  MAX_OUTPUT_TOLD,
  MAX_RECOVERY_PROPOSALS,
  MISSION_STEP_KINDS,
  ONE_LINE,
  checkMissionStepAgainstGoalConstraints,
  copyOf,
  describeFrom,
  formatRecoveryDiff,
  formatToolStepCommand,
  printedBy,
  stepKindOf,
  tidy,
  unseenInCommand,
  validateStructuredToolCall,
} from "./planningAndViews.ts";
import type {
  AnsweredFrom,
  DurableMission,
  MissionDeps,
  MissionRecoveryProposal,
  MissionRecoveryProposalInput,
  MissionStep,
  MissionStepKind,
  MissionThreadEntry,
  MissionToolCall,
  StepVerdict,
} from "./types.ts";

export interface MissionRecoveryHost {
  deps: MissionDeps;
  findMission: (id: string) => DurableMission | undefined;
  now: () => Date;
  ensureLoaded: () => Promise<void>;
  pushThread: (
    mission: DurableMission,
    by: MissionThreadEntry["by"],
    kind: MissionThreadEntry["kind"],
    text: string,
    at?: Date,
  ) => MissionThreadEntry | null;
  save: () => Promise<void>;
  notifyPinned: () => void;
  advance: (id: string) => void;
}

/**
 * Explicitly approves a pending bounded (`<= 2`) recovery proposal for a blocked mission step
 * (`O-5`). Applies the revised command/toolCall ONLY after human approval + fresh `judge()`
 * validation, then resumes execution from that step.
 */
export async function approveRecoveryProposalImpl(
  host: MissionRecoveryHost,
  missionId: string,
  proposalId: string,
  by: AnsweredFrom = { from: "pc" },
): Promise<{ ok: boolean; reason?: string; mission?: DurableMission }> {
  await host.ensureLoaded();
  const mission = host.findMission(missionId);
  if (!mission || mission.state !== "blocked") {
    return { ok: false, reason: "Mission is not blocked awaiting recovery approval." };
  }
  const stepIndex = mission.steps.findIndex(
    (s) => s.pendingRecovery?.id === proposalId && s.pendingRecovery.status === "pending",
  );
  const step = stepIndex >= 0 ? mission.steps[stepIndex] : undefined;
  const proposal = step?.pendingRecovery;
  if (!step || !proposal) {
    return { ok: false, reason: `No pending recovery proposal "${proposalId}" found.` };
  }
  if (by.from === "device" && !mission.pinnedToDevices) {
    return { ok: false, reason: "Only the PC or a pinned device may approve this recovery proposal." };
  }

  const candidate: MissionStep = {
    ...structuredClone(step),
    kind: proposal.proposed.kind,
    command: proposal.proposed.command,
    ...(proposal.proposed.toolCall
      ? { toolCall: structuredClone(proposal.proposed.toolCall) }
      : {}),
    state: "waiting",
    tried: 0,
    approved: null,
    finishedAt: null,
  };
  if (!proposal.proposed.toolCall) {
    delete candidate.toolCall;
  }

  const constraintViolation = checkMissionStepAgainstGoalConstraints(mission.goal, candidate);
  if (constraintViolation) {
    proposal.status = "rejected";
    proposal.decidedAt = host.now().toISOString();
    proposal.decidedBy = by;
    step.pendingRecovery = null;
    host.pushThread(
      mission,
      { from: "mission" },
      "approval",
      `Recovery proposal ${proposal.id} refused by mission constraints: ${constraintViolation}`,
    );
    await host.save();
    if (mission.pinnedToDevices) host.notifyPinned();
    return { ok: false, reason: constraintViolation };
  }
  const verdict = await host.deps.judge(structuredClone(candidate));
  if (verdict.decision === "refuse") {
    proposal.status = "rejected";
    proposal.decidedAt = host.now().toISOString();
    proposal.decidedBy = by;
    step.pendingRecovery = null;
    host.pushThread(
      mission,
      { from: "mission" },
      "approval",
      `Recovery proposal ${proposal.id} refused by rules: ${verdict.reason}`,
    );
    await host.save();
    if (mission.pinnedToDevices) host.notifyPinned();
    return { ok: false, reason: verdict.reason };
  }
  if (verdict.decision === "ask" && verdict.sensitive && by.from !== "pc") {
    return {
      ok: false,
      reason: "Sensitive revised step must be approved at the PC, not from a remote device.",
    };
  }

  const decidedAt = host.now().toISOString();
  const safeBy: AnsweredFrom =
    by.from === "pc" ? { from: "pc" } : { from: "device", name: by.name.slice(0, 60) };
  step.kind = candidate.kind;
  step.command = candidate.command;
  if (candidate.toolCall) {
    step.toolCall = candidate.toolCall;
  } else {
    delete step.toolCall;
  }
  step.state = "waiting";
  step.tried = 0;
  step.finishedAt = null;
  step.pendingRecovery = null;
  step.approved =
    verdict.decision === "ask"
      ? {
          at: decidedAt,
          by: safeBy,
          print: host.deps.fingerprint(structuredClone(step)),
        }
      : null;
  mission.state = "planned";
  mission.note = null;
  host.pushThread(
    mission,
    safeBy,
    "approval",
    `Approved recovery proposal ${proposal.id} (attempt ${proposal.attempt}/${MAX_RECOVERY_PROPOSALS}) for step ${stepIndex + 1} ${describeFrom(safeBy)}: ${proposal.diff}`,
  );
  await host.save();
  if (mission.pinnedToDevices) host.notifyPinned();
  host.advance(missionId);
  return { ok: true, mission: copyOf(mission) };
}

/** Rejects a pending recovery proposal without mutating the failed step; mission stays blocked. */
export async function rejectRecoveryProposalImpl(
  host: MissionRecoveryHost,
  missionId: string,
  proposalId: string,
  by: AnsweredFrom = { from: "pc" },
): Promise<boolean> {
  await host.ensureLoaded();
  const mission = host.findMission(missionId);
  if (!mission || mission.state !== "blocked") return false;
  if (by.from === "device" && !mission.pinnedToDevices) return false;
  const stepIndex = mission.steps.findIndex(
    (s) => s.pendingRecovery?.id === proposalId && s.pendingRecovery.status === "pending",
  );
  const step = stepIndex >= 0 ? mission.steps[stepIndex] : undefined;
  const proposal = step?.pendingRecovery;
  if (!step || !proposal) return false;
  const safeBy: AnsweredFrom =
    by.from === "pc" ? { from: "pc" } : { from: "device", name: by.name.slice(0, 60) };
  step.pendingRecovery = null;
  mission.note = `You declined the revised step for step ${stepIndex + 1} of "${mission.title}" ("${step.title}"), so it stayed blocked.`;
  host.pushThread(
    mission,
    safeBy,
    "approval",
    `Rejected recovery proposal ${proposal.id} for step ${stepIndex + 1} ${describeFrom(safeBy)}.`,
  );
  await host.save();
  if (mission.pinnedToDevices) host.notifyPinned();
  return true;
}

/**
 * Generates at most `MAX_RECOVERY_PROPOSALS` (2) human-approval-gated recovery proposals per
 * failed step (`O-5`). NEVER mutates `step.command` / `step.toolCall` and NEVER retries
 * automatically — returns a clear `"Step N failed because X; approve revised step?"` note.
 */
export async function maybeProposeBoundedRecoveryImpl(
  host: MissionRecoveryHost,
  mission: DurableMission,
  stepIndex: number,
  step: MissionStep,
  signal: AbortSignal,
): Promise<string | null> {
  if (!host.deps.proposeRecovery) return null;
  const priorAttempts = step.recoveryAttempts ?? 0;
  const rawFailure = printedBy(step) || "the step failed";
  if (priorAttempts >= MAX_RECOVERY_PROPOSALS) {
    return `Step ${stepIndex + 1} of "${mission.title}" ("${step.title}") failed because ${rawFailure} (recovery proposal limit of ${MAX_RECOVERY_PROPOSALS} reached; staying blocked).`;
  }
  const attempt = priorAttempts + 1;
  let proposalInput: MissionRecoveryProposalInput | null;
  try {
    proposalInput = await host.deps.proposeRecovery(
      {
        mission: copyOf(mission),
        stepIndex,
        step: structuredClone(step),
        failureReason: rawFailure,
        attempt,
        maxAttempts: MAX_RECOVERY_PROPOSALS,
      },
      signal,
    );
  } catch {
    proposalInput = null;
  }
  if (signal.aborted || !proposalInput) return null;

  const currentKind = stepKindOf(step);
  const nextKindRaw = proposalInput.kind ?? proposalInput.toolCall?.kind ?? currentKind;
  if (!(MISSION_STEP_KINDS as readonly string[]).includes(nextKindRaw)) {
    return null;
  }
  const nextKind = nextKindRaw as MissionStepKind;
  if (nextKind !== "shell" && step.where !== "here") {
    return null;
  }

  let nextCommand: string;
  let nextToolCall: MissionToolCall | undefined;
  if (nextKind === "shell") {
    nextCommand = typeof proposalInput.command === "string" ? proposalInput.command.trim() : "";
    if (
      !nextCommand ||
      nextCommand.length > MAX_COMMAND_CHARS ||
      !ONE_LINE.test(nextCommand) ||
      unseenInCommand(nextCommand)
    ) {
      return null;
    }
  } else {
    const checked = validateStructuredToolCall(
      `Step ${stepIndex + 1}`,
      nextKind,
      proposalInput.toolCall?.tool ?? proposalInput.tool,
      proposalInput.toolCall?.args ?? proposalInput.args,
    );
    if ("problem" in checked) return null;
    nextToolCall = checked.toolCall;
    const customCmd = typeof proposalInput.command === "string" ? proposalInput.command.trim() : "";
    nextCommand = customCmd || formatToolStepCommand(nextToolCall);
    if (
      !nextCommand ||
      nextCommand.length > MAX_COMMAND_CHARS ||
      !ONE_LINE.test(nextCommand) ||
      unseenInCommand(nextCommand)
    ) {
      return null;
    }
  }

  // Refuse no-op recovery proposals that propose the exact same step unchanged.
  if (
    nextKind === currentKind &&
    nextCommand === step.command &&
    JSON.stringify(nextToolCall ?? null) === JSON.stringify(step.toolCall ?? null)
  ) {
    return null;
  }

  const candidate: MissionStep = {
    ...structuredClone(step),
    kind: nextKind,
    command: nextCommand,
    ...(nextToolCall ? { toolCall: nextToolCall } : {}),
  };
  if (!nextToolCall) delete candidate.toolCall;

  // Pre-screen the proposed revision through `judge` so illegal commands are never offered.
  const verdict = await host.deps.judge(candidate).catch(
    (err: unknown): StepVerdict => ({
      decision: "refuse",
      reason: err instanceof Error ? err.message : String(err),
    }),
  );
  if (signal.aborted) return null;
  if (verdict.decision === "refuse") {
    step.recoveryAttempts = attempt;
    host.pushThread(
      mission,
      { from: "mission" },
      "state",
      `Recovery proposal ${attempt}/${MAX_RECOVERY_PROPOSALS} for step ${stepIndex + 1} was blocked by rules: ${verdict.reason}`,
    );
    return `Step ${stepIndex + 1} of "${mission.title}" ("${step.title}") failed because ${rawFailure}; proposed recovery was disallowed by rules (${verdict.reason}).`;
  }

  const proposed = {
    kind: nextKind,
    command: nextCommand,
    ...(nextToolCall ? { toolCall: nextToolCall } : {}),
  };
  const diff = formatRecoveryDiff(step, proposed);
  const rationale =
    tidy(withoutSecrets(proposalInput.rationale), 300) || "Adjusted step parameters after failure.";
  const proposal: MissionRecoveryProposal = {
    id: `r-${randomBytes(3).toString("hex")}`,
    stepIndex,
    attempt,
    createdAt: host.now().toISOString(),
    failureReason: tidy(withoutSecrets(rawFailure), MAX_OUTPUT_TOLD),
    rationale,
    proposed,
    diff,
    status: "pending",
  };

  step.recoveryAttempts = attempt;
  step.pendingRecovery = proposal;
  const promptNote = `Step ${stepIndex + 1} failed because ${proposal.failureReason}; approve revised step? (${proposal.diff})`;
  host.pushThread(
    mission,
    { from: "mission" },
    "approval",
    `Recovery proposal ${proposal.id} (${attempt}/${MAX_RECOVERY_PROPOSALS}): ${promptNote}`,
  );
  return promptNote;
}
