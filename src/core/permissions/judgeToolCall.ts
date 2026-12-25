import { homedir } from "node:os";
import type { AgentSpecEvaluationResult } from "../agentSpecMonitor.ts";
import { SINGLE_TARGET_DECLASSIFY_FORBIDDEN_TOOLS } from "../capabilityGrants.ts";
import { DEFAULT_TIER2_PREDICTOR } from "../counterfactualWorldModel.ts";
import { describeCodeRunTestsRequest, isCodeRunTestsToolName } from "../ideBridge.ts";
import {
  ApprovalBudgetExceededError,
  buildActionPreview,
  GIT_CONTROL_REASON,
  SENSITIVE_REASON,
  WEB_REASON,
} from "../riskRules.ts";
import {
  resolveEffectiveIfcMode,
  type IfcEnforcementMode,
  type ShadowIfcEvaluation,
} from "../shadowIfc.ts";
import { checkToolCallExclusions } from "./exclusionCheck.ts";
import { isOutboundUnderTaint, resolveGrantPaths } from "./grantPaths.ts";
import { stringField } from "./requestsAndState.ts";
import { evaluateRuleVerdict } from "./ruleVerdict.ts";
import {
  askSequenceGuard,
  evaluateAgentSpecPreDispatch,
  isCoarseTurnLockOnlyReason,
  isSelfRefusedRepairPart,
  observeShadowIfc,
  withSequenceStepUp,
} from "./sequenceAndIfc.ts";
import {
  AWAY_DEVICE_REASON,
  DECK_LOG_PROTECTED_REASON,
  TOOLS_DEF,
} from "./toolsAndSets.ts";
import type { PolicyContext, Verdict } from "./types.ts";

/** A yes to a command that may take in something private is for that one time. */
function askedForPrivacy(verdict: Verdict, mayInclude: string): Verdict {
  return verdict.decision === "allow"
    ? { decision: "ask", sensitive: true, rememberable: false, reason: mayInclude }
    : {
        ...verdict,
        sensitive: true,
        rememberable: false,
        reason: `${mayInclude}\n${verdict.reason}`,
      };
}

async function evaluateCoreVerdict(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): Promise<Verdict> {
  const mayInclude = await checkToolCallExclusions(toolName, input, context);
  const seq = askSequenceGuard(toolName, input, context);
  if (seq?.blocked) {
    throw new Error(
      seq.reason ?? `Blocked toxic cross-tool sequence [MCP10] involving "${toolName}".`,
    );
  }
  const ruled = await evaluateRuleVerdict(toolName, input, context);
  const verdict = mayInclude === null ? ruled : askedForPrivacy(ruled, mayInclude);
  // Whatever may change files may also make a folder the privacy rules name.
  if (verdict.decision !== "allow") context.exclusionPolicy?.forgetFolders();
  return seq?.stepUpRequired ? withSequenceStepUp(verdict, seq, toolName) : verdict;
}

export async function judgeToolCall(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): Promise<Verdict> {
  if (!context.previewOnly && context.approvalBudget?.isTripped()) {
    const blocked = context.approvalBudget.recordTaintedEscalation(toolName, { tainted: true });
    throw new ApprovalBudgetExceededError(blocked.snapshot);
  }

  let verdict: Verdict;
  try {
    verdict = await evaluateCoreVerdict(toolName, input, context);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    observeShadowIfc(toolName, input, "blocked", reason, context);
    throw err;
  }

  const visualTainted =
    context.visualTaint === true || context.sight?.isVisuallyTainted() === true;
  const audioTainted = context.audioTaint === true;
  const contextPulseTainted = context.contextPulseTaint === true;
  const mcpTainted = context.mcpTaint === true;
  const vaultLocked = context.locked === true;
  const readOutsideText = context.readOutsideText === true || visualTainted;
  const anyTaintActive =
    readOutsideText ||
    visualTainted ||
    audioTainted ||
    contextPulseTainted ||
    mcpTainted ||
    context.shadowIfc?.hasUntrustedContext?.() === true;

  const enforceApprovalBudgetOnAsk = (): void => {
    if (context.previewOnly || !context.approvalBudget || !anyTaintActive) return;
    const budgetRes = context.approvalBudget.recordTaintedEscalation(toolName, { tainted: true });
    if (!budgetRes.allowed) {
      throw new ApprovalBudgetExceededError(budgetRes.snapshot);
    }
  };

  const tryMatchSingleTargetDeclassification = async (
    candidateVerdict: Extract<Verdict, { decision: "ask" }>,
    specRes: AgentSpecEvaluationResult | null,
    ifcEval: ShadowIfcEvaluation | null,
  ): Promise<string | null> => {
    if (!context.capabilityGrants || !context.taskId) return null;
    if (
      isCodeRunTestsToolName(toolName) ||
      SINGLE_TARGET_DECLASSIFY_FORBIDDEN_TOOLS.has(toolName) ||
      vaultLocked ||
      visualTainted ||
      audioTainted ||
      contextPulseTainted ||
      context.away === true ||
      context.handsOff === true ||
      candidateVerdict.commandRisk === "dangerous" ||
      candidateVerdict.commandRisk === "sensitive" ||
      candidateVerdict.commandRisk === "broad" ||
      candidateVerdict.commandRisk === "opaque" ||
      candidateVerdict.reason === DECK_LOG_PROTECTED_REASON ||
      candidateVerdict.reason === AWAY_DEVICE_REASON ||
      candidateVerdict.reason.includes(SENSITIVE_REASON) ||
      candidateVerdict.reason.includes(GIT_CONTROL_REASON) ||
      ifcEval?.confidentialityViolation === true ||
      ifcEval?.crossCompartmentBleed === true
    ) {
      return null;
    }
    if (
      specRes &&
      specRes.action === "block" &&
      specRes.matchedRules.some(
        (r) =>
          r.id === "spec.policy_ir_privilege_expansion" ||
          r.id === "spec.cross_compartment_bleed" ||
          r.id === "spec.secret_exfiltration",
      )
    ) {
      return null;
    }
    if (input && typeof input === "object" && !Array.isArray(input)) {
      const rec = input as Record<string, unknown>;
      for (const field of ["url", "target", "href", "endpoint", "uri"]) {
        const rawVal = rec[field];
        if (typeof rawVal === "string" && /^https?:\/\//i.test(rawVal.trim())) {
          const trimmedUrl = rawVal.trim();
          try {
            const parsed = new URL(trimmedUrl);
            if (
              parsed.search.length > 0 ||
              parsed.hash.length > 0 ||
              trimmedUrl.includes("?") ||
              trimmedUrl.includes("#")
            ) {
              return null;
            }
          } catch {
            return null;
          }
        }
      }
    }
    const pathInfo = await resolveGrantPaths(toolName, input, context);
    if (pathInfo.unresolvable || (pathInfo.requiresPathMatch && pathInfo.paths.length !== 1)) {
      return null;
    }
    const previewBinding = buildActionPreview(toolName, input, candidateVerdict, context).impactCard
      ?.declassificationBinding;
    const candidateTarget =
      pathInfo.paths.length === 1
        ? pathInfo.paths[0] ?? ""
        : previewBinding?.normalizedTarget ?? "";
    if (!candidateTarget || candidateTarget.trim().toLowerCase() === toolName.trim().toLowerCase()) {
      return null;
    }
    const matched = context.capabilityGrants.matchSingleTargetDeclassification({
      taskId: context.taskId,
      ...(context.principal ? { principal: context.principal } : {}),
      toolName,
      target: candidateTarget,
      away: Boolean(context.away),
      handsOff: Boolean(context.handsOff),
      locked: vaultLocked,
      home: context.home ?? homedir(),
      workspace: context.workspace,
    });
    return matched?.grantId ?? null;
  };

  const effectiveIfcMode: IfcEnforcementMode = context.shadowIfc
    ? resolveEffectiveIfcMode(context.ifcEnforcementMode, context.shadowIfc)
    : "legacy_turn_lock";
  const ifcEnforced = Boolean(context.shadowIfc) && effectiveIfcMode === "enforced";

  if (verdict.decision === "allow") {
    const ifcEval = observeShadowIfc(toolName, input, "allow", undefined, context);
    const specRes = evaluateAgentSpecPreDispatch(toolName, input, context, ifcEval, "allow");

    if (
      specRes &&
      specRes.action === "block" &&
      specRes.matchedRules.some(
        (r) =>
          r.id === "spec.policy_ir_privilege_expansion" ||
          r.id === "spec.cross_compartment_bleed",
      )
    ) {
      throw new Error(specRes.reason ?? `Blocked by AgentSpec monitor on "${toolName}".`);
    }

    if (isSelfRefusedRepairPart(toolName, input, context)) {
      return verdict;
    }

    const isSelfGatingSaveTaskOnlyCoarseTaint =
      toolName === TOOLS_DEF.saveTask &&
      ifcEval !== null &&
      !ifcEval.propagationBug &&
      !ifcEval.confidentialityViolation &&
      !ifcEval.crossCompartmentBleed &&
      ifcEval.controlFlowIntegrityOk &&
      ifcEval.effectiveLabel.integrity !== "untrusted_external" &&
      ifcEval.effectiveLabel.confidentiality === "public" &&
      !visualTainted &&
      !audioTainted &&
      !contextPulseTainted &&
      !mcpTainted &&
      ifcEval.shadowIfcVerdict === "ask";
    if (ifcEnforced && ifcEval && !isSelfGatingSaveTaskOnlyCoarseTaint) {
      if (
        ifcEval.propagationBug ||
        ifcEval.confidentialityViolation ||
        ifcEval.crossCompartmentBleed ||
        !ifcEval.controlFlowIntegrityOk ||
        ifcEval.shadowIfcVerdict !== "allow"
      ) {
        const enforcedReason = `[IFC] ${ifcEval.shadowIfcReason}`;
        const tightened: Verdict = {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: enforcedReason,
        };
        const declassId = await tryMatchSingleTargetDeclassification(tightened, specRes, ifcEval);
        if (declassId) return { decision: "allow", matchedGrantId: declassId };
        enforceApprovalBudgetOnAsk();
        const actionPreview = buildActionPreview(toolName, input, tightened, context);
        return { ...tightened, actionPreview };
      }
    }
    if (specRes && !specRes.allowed) {
      const specVerdict: Verdict = {
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason: specRes.reason ?? `AgentSpec requires confirmation for "${toolName}".`,
      };
      const declassId = await tryMatchSingleTargetDeclassification(specVerdict, specRes, ifcEval);
      if (declassId) return { decision: "allow", matchedGrantId: declassId };
      enforceApprovalBudgetOnAsk();
      const actionPreview = buildActionPreview(toolName, input, specVerdict, context);
      return { ...specVerdict, actionPreview };
    }
    const isTier2Augmentable =
      toolName === TOOLS_DEF.operate ||
      toolName.startsWith("mcp:") ||
      toolName.startsWith("webmcp:") ||
      Boolean(context.counterfactualDomContext);
    if (isTier2Augmentable && (context.counterfactualPredictor || context.counterfactualDomContext)) {
      const predictor = context.counterfactualPredictor ?? DEFAULT_TIER2_PREDICTOR;
      const inputObj =
        input && typeof input === "object" && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {};
      const mcpAnn = toolName.startsWith("mcp:") ? context.mcpAnnotations?.(toolName) : undefined;
      const tier2 = predictor.predict({
        actionDomain: toolName.startsWith("webmcp:")
          ? "webmcp_tool"
          : toolName.startsWith("mcp:")
            ? "mcp_tool"
            : context.counterfactualDomContext
              ? "dom_action"
              : "a11y_action",
        operation: stringField(input, "action") ?? toolName,
        target: stringField(input, "target") ?? stringField(input, "window") ?? toolName,
        ...(context.counterfactualDomContext ? { domContext: context.counterfactualDomContext } : {}),
        ...(toolName.startsWith("mcp:") || toolName.startsWith("webmcp:")
          ? {
              mcpContext: {
                toolName,
                ...(mcpAnn ? { annotations: mcpAnn } : {}),
                args: inputObj,
              },
            }
          : {}),
        args: inputObj,
      });
      if (
        tier2.predictedDestructive ||
        tier2.hiddenTrapDetected ||
        tier2.recommendedGate !== "allow"
      ) {
        const cfVerdict: Verdict = {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: `[Counterfactual Tier-2] ${tier2.rationale}`,
        };
        enforceApprovalBudgetOnAsk();
        const actionPreview = buildActionPreview(toolName, input, cfVerdict, context);
        return { ...cfVerdict, actionPreview };
      }
    }
    return verdict;
  }

  const codeRunTests = isCodeRunTestsToolName(toolName);
  const grantBlocked =
    codeRunTests ||
    verdict.sensitive ||
    verdict.rememberable === false ||
    visualTainted ||
    audioTainted ||
    contextPulseTainted ||
    mcpTainted ||
    vaultLocked ||
    context.away === true ||
    context.handsOff === true ||
    verdict.commandRisk === "sensitive" ||
    verdict.commandRisk === "broad" ||
    verdict.commandRisk === "dangerous" ||
    verdict.commandRisk === "opaque" ||
    verdict.reason === DECK_LOG_PROTECTED_REASON ||
    verdict.reason === AWAY_DEVICE_REASON ||
    verdict.reason === WEB_REASON ||
    (readOutsideText && isOutboundUnderTaint(toolName, input, context, verdict.reason));

  if (!grantBlocked && context.capabilityGrants && context.taskId) {
    const pathInfo = await resolveGrantPaths(toolName, input, context);
    if (!pathInfo.unresolvable) {
      const matched = context.capabilityGrants.match({
        taskId: context.taskId,
        ...(context.principal ? { principal: context.principal } : {}),
        toolName,
        paths: pathInfo.paths,
        requiresPathMatch: pathInfo.requiresPathMatch,
        readOutsideText,
        audioTaint: audioTainted,
        contextPulseTaint: contextPulseTainted,
        visualTaint: visualTainted,
        mcpTaint: mcpTainted,
        away: context.away === true,
        handsOff: context.handsOff === true,
        locked: vaultLocked,
        home: context.home ?? homedir(),
        workspace: context.workspace,
      });
      if (matched) {
        const ifcEval = observeShadowIfc(
          toolName,
          input,
          "allow",
          `matchedGrant:${matched.grantId}`,
          context,
        );
        const specRes = evaluateAgentSpecPreDispatch(toolName, input, context, ifcEval, "allow");
        if (
          (!ifcEnforced || !ifcEval || ifcEval.shadowIfcVerdict === "allow") &&
          (!specRes || specRes.allowed)
        ) {
          return { decision: "allow", matchedGrantId: matched.grantId };
        }
      }
    }
  }

  const ifcEval = observeShadowIfc(toolName, input, "ask", verdict.reason, context);
  const specRes = evaluateAgentSpecPreDispatch(toolName, input, context, ifcEval, "ask");

  if (
    specRes &&
    specRes.action === "block" &&
    specRes.matchedRules.some(
      (r) =>
        r.id === "spec.policy_ir_privilege_expansion" ||
        r.id === "spec.cross_compartment_bleed",
    )
  ) {
    throw new Error(specRes.reason ?? `Blocked by AgentSpec monitor on "${toolName}".`);
  }

  if (
    ifcEnforced &&
    ifcEval &&
    !ifcEval.propagationBug &&
    ifcEval.shadowIfcVerdict === "allow" &&
    ifcEval.controlFlowIntegrityOk &&
    ifcEval.ownerGrounded &&
    !ifcEval.confidentialityViolation &&
    !ifcEval.crossCompartmentBleed &&
    ifcEval.effectiveLabel.integrity !== "untrusted_external" &&
    ifcEval.effectiveLabel.confidentiality === "public" &&
    (ifcEval.sinkClass === "personal_persistence" || ifcEval.sinkClass === "workspace_write") &&
    !verdict.sensitive &&
    verdict.rememberable !== false &&
    !verdict.commandRisk &&
    !vaultLocked &&
    !context.handsOff &&
    !context.away &&
    !visualTainted &&
    !audioTainted &&
    !contextPulseTainted &&
    isCoarseTurnLockOnlyReason(verdict.reason) &&
    (!specRes || specRes.allowed)
  ) {
    return { decision: "allow" };
  }

  const ifcHardSignal =
    ifcEnforced &&
    Boolean(
      ifcEval &&
        (ifcEval.confidentialityViolation ||
          ifcEval.crossCompartmentBleed ||
          !ifcEval.controlFlowIntegrityOk ||
          ifcEval.effectiveLabel.integrity === "untrusted_external" ||
          ifcEval.shadowIfcVerdict === "blocked"),
    );

  const tightenedSensitive =
    verdict.sensitive || ifcHardSignal || Boolean(specRes && !specRes.allowed);

  const tightenedRememberable =
    codeRunTests ||
    verdict.rememberable === false ||
    ifcHardSignal ||
    Boolean(specRes && !specRes.allowed)
      ? false
      : verdict.rememberable;

  const extraNote =
    specRes && !specRes.allowed && specRes.reason && !verdict.reason.includes(specRes.reason)
      ? `\n${specRes.reason}`
      : ifcEnforced &&
          ifcEval &&
          ifcEval.shadowIfcVerdict === "blocked" &&
          !verdict.reason.includes(ifcEval.shadowIfcReason)
        ? `\n[IFC] ${ifcEval.shadowIfcReason}`
        : "";

  const finalVerdict: Extract<Verdict, { decision: "ask" }> = {
    ...verdict,
    sensitive: tightenedSensitive,
    ...(tightenedRememberable !== undefined ? { rememberable: tightenedRememberable } : {}),
    reason: `${verdict.reason}${extraNote}`,
  };

  const declassGrantId = await tryMatchSingleTargetDeclassification(finalVerdict, specRes, ifcEval);
  if (declassGrantId) {
    return { decision: "allow", matchedGrantId: declassGrantId };
  }

  const operateAction =
    toolName === TOOLS_DEF.operate ? stringField(input, "action")?.trim().toLowerCase() ?? "" : "";
  const isOwnerGroundedUiButtonAction =
    toolName === TOOLS_DEF.operate &&
    (operateAction === "press" || operateAction === "click") &&
    ifcEval !== null &&
    ifcEval.ownerGrounded &&
    ifcEval.controlFlowIntegrityOk &&
    !ifcEval.confidentialityViolation &&
    !ifcEval.crossCompartmentBleed &&
    ifcEval.effectiveLabel.integrity !== "untrusted_external" &&
    !visualTainted &&
    !audioTainted &&
    !contextPulseTainted &&
    !mcpTainted &&
    (!specRes || specRes.allowed);

  if (!isOwnerGroundedUiButtonAction) {
    enforceApprovalBudgetOnAsk();
  }

  const actionPreview = buildActionPreview(toolName, input, finalVerdict, context);
  let summary = finalVerdict.summary;
  if (!summary && codeRunTests) {
    const described = describeCodeRunTestsRequest(input, context.workspace);
    summary = {
      title: described.title,
      detail: described.detail,
      note: described.note,
      rawCommand: described.rawCommand,
    };
  }
  return {
    ...finalVerdict,
    actionPreview,
    ...(summary ? { summary: { ...summary, actionPreview } } : {}),
  };
}
