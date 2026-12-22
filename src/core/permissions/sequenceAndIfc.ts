import {
  AgentSpecMonitor,
  type AgentSpecEvaluationResult,
} from "../agentSpecMonitor.ts";
import {
  ANOTHER_MACHINE_REASON,
  BROAD_REASON,
  classifyToolSequenceRole,
  DANGEROUS_REASON,
  GIT_CONTROL_REASON,
  isAllowedWeatherPlace,
  SENSITIVE_REASON,
  type ToolSequenceClassification,
  type ToolSequenceEvaluation,
  type ToolSequenceEvent,
  WEB_REASON,
} from "../riskRules.ts";
import { asksFor, isBrainPart, namedIn, namesBrain } from "../selfRepair/chatControl.ts";
import {
  resolveEffectiveIfcMode,
  type ShadowIfcContextSnapshot,
  type ShadowIfcEvaluation,
} from "../shadowIfc.ts";
import { changesSomething, stringField } from "./requestsAndState.ts";
import {
  AWAY_DEVICE_REASON,
  DECK_LOG_PROTECTED_REASON,
  LOCAL_ONLY_IN_PLAIN_WORDS,
  LOCAL_ONLY_RESULT_TOOLS_DEF,
  NOT_A_PRIVATE_READ,
  TOOLS_DEF,
  UNKNOWN_ADDRESS_REASON,
} from "./toolsAndSets.ts";
import type { PolicyContext, Verdict } from "./types.ts";

const DEFAULT_SHARED_AGENT_SPEC_MONITOR = new AgentSpecMonitor();

function buildIfcContextSnapshot(
  context: PolicyContext,
  options?: { mcpReadOnlyAutoAllow?: boolean },
): ShadowIfcContextSnapshot {
  const visualTainted =
    context.visualTaint === true || context.sight?.isVisuallyTainted() === true;
  return {
    workspace: context.workspace,
    ...(context.home ? { home: context.home } : {}),
    ...(context.readOutsideText ? { readOutsideText: true } : {}),
    ...(context.onlyLocalReadOnlyOutsideText !== undefined
      ? { onlyLocalReadOnlyOutsideText: context.onlyLocalReadOnlyOutsideText }
      : {}),
    ...(visualTainted ? { visualTaint: true } : {}),
    ...(context.audioTaint ? { audioTaint: true } : {}),
    ...(context.contextPulseTaint ? { contextPulseTaint: true } : {}),
    ...(context.mcpTaint ? { mcpTaint: true } : {}),
    ...(context.mcpSchemasOffered ? { mcpSchemasOffered: true } : {}),
    ...(options?.mcpReadOnlyAutoAllow ? { mcpReadOnlyAutoAllow: true } : {}),
    ...(context.handsOff ? { handsOff: true } : {}),
    ...(context.locked ? { locked: true } : {}),
    ...(context.away ? { away: true } : {}),
    ...(context.pointerTakenOver ? { pointerTakenOver: true } : {}),
    ...(context.privateDirs ? { privateDirs: context.privateDirs } : {}),
    ...(context.protectedFiles ? { protectedFiles: context.protectedFiles } : {}),
    ...(context.weatherAllowedPlaces
      ? { weatherAllowedPlaces: context.weatherAllowedPlaces }
      : {}),
    ...(context.isKnownAddress ? { isKnownAddress: context.isKnownAddress } : {}),
    ...(context.ifcEnforcementMode ? { ifcEnforcementMode: context.ifcEnforcementMode } : {}),
    ...(context.activeCompartment ? { activeCompartment: context.activeCompartment } : {}),
    ...(context.targetCompartment ? { targetCompartment: context.targetCompartment } : {}),
  };
}

export function observeShadowIfc(
  toolName: string,
  input: unknown,
  decision: "allow" | "ask" | "blocked",
  reason: string | undefined,
  context: PolicyContext,
): ShadowIfcEvaluation | null {
  const observer = context.shadowIfc;
  if (!observer) return null;
  const mcpReadOnlyAutoAllow =
    toolName.startsWith("mcp:") &&
    decision === "allow" &&
    !context.readOutsideText &&
    !context.mcpTaint &&
    context.mcpAnnotations?.(toolName)?.readOnlyHint !== false;
  try {
    return observer.observeToolVerdict(
      toolName,
      input,
      decision,
      reason,
      buildIfcContextSnapshot(context, { mcpReadOnlyAutoAllow }),
      undefined,
      {
        ...(context.ifcControlFlowLabel ? { controlFlowLabel: context.ifcControlFlowLabel } : {}),
        ...(context.ifcArgFieldLabels ? { argFieldLabels: context.ifcArgFieldLabels } : {}),
        ...(context.ifcEnforcementMode ? { modeOverride: context.ifcEnforcementMode } : {}),
      },
    );
  } catch {
    return null;
  }
}

export function isCoarseTurnLockOnlyReason(reason: string): boolean {
  if (!reason) return false;
  if (
    reason.includes("[MCP10]") ||
    reason.includes(SENSITIVE_REASON) ||
    reason.includes(GIT_CONTROL_REASON) ||
    reason.includes(DECK_LOG_PROTECTED_REASON) ||
    reason.includes(AWAY_DEVICE_REASON) ||
    reason.includes(BROAD_REASON) ||
    reason.includes(DANGEROUS_REASON) ||
    reason.includes(ANOTHER_MACHINE_REASON) ||
    reason.includes(WEB_REASON) ||
    reason.includes(UNKNOWN_ADDRESS_REASON)
  ) {
    return false;
  }
  return /(?:She has read (?:a calendar, )?a web page|External MCP tool descriptions are loaded on this turn)/i.test(
    reason,
  );
}

function isAllowlistedEgressDestination(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): boolean {
  if (toolName === TOOLS_DEF.weather) {
    const place = stringField(input, "place") ?? "";
    return isAllowedWeatherPlace(place, context.weatherAllowedPlaces);
  }
  if (toolName === TOOLS_DEF.readWebPage || toolName === TOOLS_DEF.open) {
    const url = stringField(input, "url") ?? stringField(input, "target") ?? "";
    return Boolean(url && context.isKnownAddress?.(url));
  }
  return false;
}

export function evaluateAgentSpecPreDispatch(
  toolName: string,
  input: unknown,
  context: PolicyContext,
  ifcEval: ShadowIfcEvaluation | null,
  baseDecision?: "allow" | "ask",
): AgentSpecEvaluationResult | null {
  const ifcEnforced =
    Boolean(context.shadowIfc) &&
    resolveEffectiveIfcMode(context.ifcEnforcementMode, context.shadowIfc) === "enforced";
  const monitor =
    context.agentSpecMonitor ??
    (ifcEnforced || context.activePolicyIr ? DEFAULT_SHARED_AGENT_SPEC_MONITOR : null);
  if (!monitor) return null;
  const visualTainted =
    context.visualTaint === true || context.sight?.isVisuallyTainted() === true;
  const privCtx = context.shadowIfc?.hasPrivateOrSecretContext?.() ?? {
    hasPrivate: false,
    hasSecret: false,
  };
  const hasTruncatedPrivate = context.shadowIfc?.hasTruncatedPrivateContext?.() === true;
  const cleanProvenWebSearch =
    ifcEnforced &&
    Boolean(ifcEval) &&
    toolName === TOOLS_DEF.webSearch &&
    !privCtx.hasSecret &&
    !hasTruncatedPrivate &&
    ifcEval?.effectiveLabel.confidentiality === "public" &&
    ifcEval?.effectiveLabel.integrity !== "untrusted_external";
  const cleanMcpReadOnly =
    toolName.startsWith("mcp:") &&
    baseDecision === "allow" &&
    !privCtx.hasSecret &&
    !privCtx.hasPrivate &&
    !context.readOutsideText &&
    !context.mcpTaint &&
    context.mcpAnnotations?.(toolName)?.readOnlyHint !== false;
  return monitor.evaluate({
    trigger: "before_tool_dispatch",
    toolName,
    args: input,
    requestedCapability: context.requestedCapability ?? toolName,
    ...(ifcEval ? { ifcLabel: ifcEval.effectiveLabel, sinkClass: ifcEval.sinkClass } : {}),
    ...(ifcEval ? { controlFlowIntegrityOk: ifcEval.controlFlowIntegrityOk } : {}),
    ...(context.activeCompartment ? { activeCompartment: context.activeCompartment } : {}),
    ...(context.targetCompartment ? { targetCompartment: context.targetCompartment } : {}),
    ...(context.activePolicyIr ? { activePolicyIr: context.activePolicyIr } : {}),
    readOutsideText: context.readOutsideText === true,
    readPrivateData: cleanProvenWebSearch ? false : privCtx.hasPrivate,
    readSecretData: privCtx.hasSecret,
    visualTaint: visualTainted,
    audioTaint: context.audioTaint === true,
    mcpTaint: context.mcpTaint === true,
    handsOff: context.handsOff === true,
    locked: context.locked === true,
    destinationAllowlisted:
      cleanMcpReadOnly || isAllowlistedEgressDestination(toolName, input, context),
  });
}

export function isSelfRefusedRepairPart(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): boolean {
  if (toolName !== TOOLS_DEF.repairPart) return false;
  const words = context.ownTurnWords ?? "";
  const action = stringField(input, "action") ?? "";
  const part = stringField(input, "part");
  const found = context.repairPart?.(part);
  const brain = found === undefined ? isBrainPart(part) : found?.key === "brain";
  return (
    !asksFor(action, words) ||
    found === null ||
    found?.refused === true ||
    (found === undefined ? brain && !namesBrain(words) : !namedIn(words, found.names))
  );
}

function readInPlainWords(toolName: string, read: ToolSequenceClassification): string {
  switch (toolName) {
    case TOOLS_DEF.readFile:
      return read.target ? `the file ${read.target}` : "a file";
    case TOOLS_DEF.clipboard:
      return "the clipboard";
    case TOOLS_DEF.runCommand:
    case TOOLS_DEF.startMission:
      return `what this command printed: ${read.target ?? ""}`.trim();
    case TOOLS_DEF.remote:
      return `a file on ${read.target ?? "another machine"}`;
    default:
      return `what "${toolName}" returned`;
  }
}

export function toolSequenceClassImpl(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): ToolSequenceClassification {
  const base = classifyToolSequenceRole(toolName, input, { context });
  if (base.role === "private_read") {
    return { ...base, what: base.what ?? readInPlainWords(toolName, base) };
  }
  if (base.role !== "neutral") return base;
  if (
    LOCAL_ONLY_RESULT_TOOLS_DEF.has(toolName) &&
    !NOT_A_PRIVATE_READ.has(toolName) &&
    !changesSomething(toolName, input)
  ) {
    return {
      role: "private_read",
      sensitive: true,
      target: toolName,
      what: LOCAL_ONLY_IN_PLAIN_WORDS[toolName] ?? `what "${toolName}" returned`,
    };
  }
  return base;
}

export function noteToolSequenceImpl(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): ToolSequenceEvent | undefined {
  const name = context.sequenceToolName ?? toolName;
  return context.sequenceGuard?.record(name, input, {
    context,
    classified: toolSequenceClassImpl(name, input, context),
    ...(context.sequenceSession ? { session: context.sequenceSession } : {}),
  });
}

export function askSequenceGuard(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): ToolSequenceEvaluation | null {
  if (!context.sequenceGuard) return null;
  const name = context.sequenceToolName ?? toolName;
  return context.sequenceGuard.evaluate(name, input, {
    context,
    classified: toolSequenceClassImpl(name, input, context),
    ...(context.sequenceSession ? { session: context.sequenceSession } : {}),
  });
}

export function withSequenceStepUp(
  verdict: Verdict,
  seq: ToolSequenceEvaluation,
  toolName: string,
): Verdict {
  const reason =
    seq.reason ??
    `"${toolName}" can send information off this computer, and something private was read a moment ago. [MCP10]`;
  const sensitive = seq.severity === "critical";
  if (verdict.decision === "allow") {
    return { decision: "ask", sensitive, rememberable: false, reason };
  }
  return {
    ...verdict,
    sensitive: verdict.sensitive || sensitive,
    rememberable: false,
    reason: verdict.reason.includes(reason) ? verdict.reason : `${verdict.reason}\n${reason}`,
  };
}
