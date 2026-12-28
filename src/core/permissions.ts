import { withLinkMemo } from "./pathIdentity.ts";
import { commandEffectImpl, runsWithoutAskingImpl } from "./permissions/commandPolicy.ts";
import { ExclusionBlockedError } from "./permissions/exclusionCheck.ts";
import { judgeToolCall } from "./permissions/judgeToolCall.ts";
import {
  changesSomething,
  describePlan,
  missionFor,
  missionNote,
  missionRequest,
  missionToPin,
  missionToResume,
  missionWantsUnpin,
  onlyReads,
  orderFor,
  orderRequest,
  stringField,
  watchFor,
  worksHisDesktop,
} from "./permissions/requestsAndState.ts";
import { noteToolSequenceImpl, toolSequenceClassImpl } from "./permissions/sequenceAndIfc.ts";
import {
  hasRlmKernelSandbox,
  LOCAL_ONLY_RESULT_TOOLS_DEF,
  MAX_CLIPBOARD_CHARS,
  OUTBOUND_EXFIL_TOOLS,
  TOOLS_DEF,
} from "./permissions/toolsAndSets.ts";
import type {
  CommandEffect,
  PolicyContext,
  RequestSummary,
  Verdict,
} from "./permissions/types.ts";
import {
  resolvePath,
  type ToolSequenceClassification,
  type ToolSequenceEvent,
} from "./riskRules.ts";
import {
  auditSecurityRules,
  type RuleAuditFinding,
  type RuleAuditInput,
  type RuleAuditReport,
  type RuleAuditSeverity,
} from "./ruleAudit.ts";

// What is risky about a path, a command or an address, for those who ask it of the rules.
export {
  type ActionBlastRadius,
  type ActionEgressClass,
  type ActionPreview,
  type ActionPreviewImpactCard,
  type ActionPreviewType,
  APPROVAL_BUDGET_PAUSE_MESSAGE,
  ApprovalBudgetCircuitBreaker,
  ApprovalBudgetExceededError,
  type ApprovalBudgetCheckResult,
  type ApprovalBudgetConfig,
  type ApprovalBudgetSnapshot,
  buildActionPreview,
  classifyCommand,
  classifyToolSequenceRole,
  type CommandRisk,
  CONVERSATION_SEQUENCE_SESSION,
  DANGEROUS_REASON,
  DEFAULT_MAX_TAINTED_ESCALATIONS_PER_EPISODE,
  DEFAULT_MAX_TAINTED_ESCALATIONS_PER_TURN,
  hasShellExpansion,
  IRREVERSIBLE_BADGE,
  isAllowedWeatherPlace,
  isBroadPath,
  isPlainWebAddress,
  isPrivateIpv4,
  isPrivatePath,
  isPublicIp,
  isSensitivePath,
  normalizeActionTargetForPreview,
  type PluginActionTraits,
  READ_ONLY_BADGE,
  SNAPSHOT_READY_BADGE,
  type ToolSequenceClassification,
  type ToolSequenceEvaluation,
  type ToolSequenceEvent,
  ToolSequenceGuard,
  type ToolSequenceGuardOptions,
  type ToolSequenceRole,
  UNDO_UNAVAILABLE_BADGE,
} from "./riskRules.ts";
export { isHiddenHomePath } from "./riskRules/pathRiskRules.ts";

/**
 * The rules for what the assistant may do without asking.
 * Facade backed by cohesive submodules under `src/core/permissions/`.
 */

/** The tools the assistant has. Their names are what the model calls. */
export const TOOLS = TOOLS_DEF;

/**
 * Tools whose results never leave this computer: saved memories and past conversations,
 * connector records, SKILL.md text, and what other people sent or said.
 */
export const LOCAL_ONLY_RESULT_TOOLS: ReadonlySet<string> = LOCAL_ONLY_RESULT_TOOLS_DEF;

/** What a command may change, judged as the permission rules judge it. */
export async function commandEffect(
  command: string,
  context: PolicyContext,
): Promise<CommandEffect> {
  return commandEffectImpl(command, context);
}

/** How long a command's folders are looked through when nobody is waiting for the answer. */
const UNHURRIED_MS = 30_000;

/**
 * True when this command, run by her directly, would need no question: it only reads or reports,
 * and it touches no private place. For one that is run again and again with nobody there to ask,
 * so it throws when that could not be told: a slow disk is no reason to take it for one that may
 * not run.
 */
export async function runsWithoutAsking(
  command: string,
  context: PolicyContext,
  patienceMs = UNHURRIED_MS,
): Promise<boolean> {
  const runs = await runsWithoutAskingImpl(command, context, patienceMs);
  if (runs !== null) return runs;
  throw new Error(
    "The folders this check goes through could not all be compared with the privacy rules in time. A check that looks in a smaller folder can be.",
  );
}

export async function toolVerdict(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): Promise<Verdict> {
  // One judgement asks the system about each name once (see `withLinkMemo`).
  const verdict = await withLinkMemo(() => judgeToolCall(toolName, input, context));
  if (context.alreadyRan === undefined || onlyReads(toolName, input)) return verdict;
  // Whatever lets the first run through (a grant, "allow for this chat") says nothing about
  // a second one.
  return verdict.decision === "ask"
    ? { ...verdict, reason: `${context.alreadyRan} ${verdict.reason}`, rememberable: false }
    : { decision: "ask", sensitive: false, reason: context.alreadyRan, rememberable: false };
}

/**
 * How the sequence guard sees one call of any tool: a read of private data, something
 * that sends off this computer, or neither.
 */
export function toolSequenceClass(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): ToolSequenceClassification {
  return toolSequenceClassImpl(toolName, input, context);
}

/**
 * Writes a call down for the sequence guard at the moment it goes ahead, so that what
 * follows it can be judged.
 */
export function noteToolSequence(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): ToolSequenceEvent | undefined {
  return noteToolSequenceImpl(toolName, input, context);
}

/** Where a path given to a tool really points, for showing to the user and for acting on. */
export function resolveToolPath(raw: string, context: PolicyContext): Promise<string> {
  return resolvePath(raw, context);
}

/** Static security policy & rule-conflict audit across configs, standing orders, and automation rules. */
export function auditPolicyConfiguration(input: RuleAuditInput): RuleAuditReport {
  return auditSecurityRules(input);
}

export {
  auditSecurityRules,
  changesSomething,
  describePlan,
  ExclusionBlockedError,
  hasRlmKernelSandbox,
  MAX_CLIPBOARD_CHARS,
  missionFor,
  missionNote,
  missionRequest,
  missionToPin,
  missionToResume,
  missionWantsUnpin,
  orderFor,
  orderRequest,
  OUTBOUND_EXFIL_TOOLS,
  stringField,
  watchFor,
  worksHisDesktop,
};

export type {
  CommandEffect,
  PolicyContext,
  RequestSummary,
  RuleAuditFinding,
  RuleAuditInput,
  RuleAuditReport,
  RuleAuditSeverity,
  Verdict,
};
