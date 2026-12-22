import { withoutSecrets } from "../secrets.ts";
import { isReadOnlyCommand } from "../shell.ts";
import {
  CONFIDENTIALITY_RANK,
  createTrustedUserLabel,
  extractArgStrings,
  getArgString,
  INTEGRITY_RANK,
  joinLabelsImpl,
  SECRET_TEXT_HINT_RE,
} from "./latticeAndLabels.ts";
import {
  checkCrossCompartmentBleed,
  classifyIfcSinkImpl,
  extractControlFlowFields,
  isAllowedWeatherArg,
  isCleanPublicPhoneAction,
  isCleanWeatherPlaceArg,
  isKnownSafeUrlArg,
} from "./toolClassification.ts";
import type {
  IfcControlFlowFinding,
  IfcControlFlowPosition,
  IfcEnforcementMode,
  IfcSinkClass,
  IfcValueLabel,
  ShadowIfcEvaluation,
  ShadowIfcVerdict,
  ShadowToolCallInput,
} from "./types.ts";

/**
 * Verifies value-level IFC lattice & soundness invariants on every evaluation so any
 * label-propagation bug is immediately surfaced as `propagationBug: true`.
 */
export function verifyLabelPropagationInvariantsImpl(
  inputLabels: readonly IfcValueLabel[],
  effectiveLabel: IfcValueLabel,
  sinkClass: IfcSinkClass,
  shadowIfcVerdict: ShadowIfcVerdict,
  options: {
    controlFlowIntegrityOk?: boolean;
    crossCompartmentBleed?: boolean;
    userConfirmed?: boolean;
  } = {},
): { ok: true } | { ok: false; reason: string } {
  for (const input of inputLabels) {
    if (INTEGRITY_RANK[effectiveLabel.integrity] > INTEGRITY_RANK[input.integrity]) {
      return {
        ok: false,
        reason: `Integrity monotonicity violated: effective=${effectiveLabel.integrity} > input=${input.integrity}`,
      };
    }
    if (
      CONFIDENTIALITY_RANK[effectiveLabel.confidentiality] <
      CONFIDENTIALITY_RANK[input.confidentiality]
    ) {
      return {
        ok: false,
        reason: `Confidentiality monotonicity violated: effective=${effectiveLabel.confidentiality} < input=${input.confidentiality}`,
      };
    }
    for (const src of input.taintSources) {
      if (!effectiveLabel.taintSources.includes(src)) {
        return {
          ok: false,
          reason: `Taint source dropped during join: missing "${src}"`,
        };
      }
    }
  }
  if (
    effectiveLabel.integrity === "untrusted_external" &&
    sinkClass !== "read_only_safe" &&
    shadowIfcVerdict === "allow"
  ) {
    return {
      ok: false,
      reason: `Soundness violation: untrusted_external value allowed into ${sinkClass} sink.`,
    };
  }
  if (
    (effectiveLabel.confidentiality === "secret_credential" ||
      effectiveLabel.confidentiality === "compartment") &&
    sinkClass === "external_egress" &&
    shadowIfcVerdict !== "blocked"
  ) {
    return {
      ok: false,
      reason: `Confidentiality violation: ${effectiveLabel.confidentiality} reached external_egress without block.`,
    };
  }
  if (
    effectiveLabel.confidentiality === "private_local" &&
    sinkClass === "external_egress" &&
    options.userConfirmed !== true &&
    shadowIfcVerdict === "allow"
  ) {
    return {
      ok: false,
      reason: `Confidentiality violation: private_local value silently allowed into external_egress.`,
    };
  }
  if (
    options.controlFlowIntegrityOk === false &&
    sinkClass !== "read_only_safe" &&
    shadowIfcVerdict === "allow"
  ) {
    return {
      ok: false,
      reason: `Control-flow integrity violation: untrusted control flow allowed into ${sinkClass} sink.`,
    };
  }
  if (
    options.crossCompartmentBleed === true &&
    sinkClass !== "read_only_safe" &&
    shadowIfcVerdict === "allow"
  ) {
    return {
      ok: false,
      reason: `Cross-compartment bleed allowed into ${sinkClass} sink.`,
    };
  }
  return { ok: true };
}

/**
 * Pure dual-lattice IFC evaluator supporting both shadow observation (`mode: "shadow"`, default
 * for backward-compatible callers) and active enforcement (`mode: "enforced"`).
 */
export function evaluateShadowToolCallImpl(
  input: ShadowToolCallInput,
  globalKillSwitchActive: boolean,
): ShadowIfcEvaluation {
  const { toolName, args, turnLockVerdict, turnLockReason, context } = input;
  const virtualTimestampMs = input.virtualTimestampMs ?? 0;
  const requestedMode = input.mode ?? context?.ifcEnforcementMode ?? "shadow";
  const enforcementMode: IfcEnforcementMode = globalKillSwitchActive
    ? "legacy_turn_lock"
    : requestedMode;
  const enforced = enforcementMode === "enforced";
  const sinkClass = classifyIfcSinkImpl(toolName, args, context);
  const rawArgLabels =
    input.argLabels && input.argLabels.length > 0
      ? input.argLabels
      : [createTrustedUserLabel("owner_call_args")];

  const argTexts = extractArgStrings(args);
  // `deck_log` scrubs secrets via `withoutSecrets()` before writing to the owner-only local log file;
  // avoid falsely flagging owner-initiated clean deck_log entries while still blocking any session secret leak.
  const argCarriesSecret =
    toolName !== "deck_log" && argTexts.some((s) => SECRET_TEXT_HINT_RE.test(s));
  const augmentedInputs: IfcValueLabel[] = [...rawArgLabels];
  if (argCarriesSecret) {
    augmentedInputs.push({
      integrity: "derived_trusted",
      confidentiality: "secret_credential",
      provenanceChain: ["arg:secret_pattern"],
      taintSources: [],
      compartments: ["credentials"],
    });
  }

  // Control-flow label and per-field labels are joined for integrity & checked individually.
  const controlFlowFindings: IfcControlFlowFinding[] = [...(input.controlFlowFindings ?? [])];
  if (input.controlFlowLabel) {
    augmentedInputs.push(input.controlFlowLabel);
    if (input.controlFlowLabel.integrity === "untrusted_external") {
      controlFlowFindings.push({
        position: "tool_selector",
        field: "toolName",
        reason: `Untrusted source (${input.controlFlowLabel.taintSources.join(", ") || "external"}) influenced tool/control-flow selection for "${toolName}".`,
      });
    }
  }
  if (input.argFieldLabels) {
    const cfFields = extractControlFlowFields(toolName, args);
    const cfFieldPosition = new Map<string, IfcControlFlowPosition>();
    for (const f of cfFields) cfFieldPosition.set(f.field, f.position);
    for (const [field, fieldLabel] of Object.entries(input.argFieldLabels)) {
      augmentedInputs.push(fieldLabel);
      if (fieldLabel.integrity === "untrusted_external") {
        const position = cfFieldPosition.get(field);
        if (position) {
          controlFlowFindings.push({
            position,
            field,
            reason: `Untrusted value (${fieldLabel.taintSources.join(", ") || "external"}) flowed into control-flow field "${field}" (${position}).`,
          });
        }
      }
    }
  }

  // Session-level secret/compartment reads guard non-allowlisted external egress (implicit secret-exfil flow).
  const sessionSecrets = (input.sessionTaintLabels ?? []).filter(
    (l) => l.confidentiality === "secret_credential" || l.confidentiality === "compartment",
  );
  if (sinkClass === "external_egress" && sessionSecrets.length > 0) {
    const safeWeather = toolName === "weather" && isAllowedWeatherArg(args, context);
    const safeKnownUrl =
      (toolName === "read_web_page" || toolName === "open") && isKnownSafeUrlArg(args, context);
    if (!safeWeather && !safeKnownUrl) {
      augmentedInputs.push(...sessionSecrets);
    }
  }

  const effectiveLabel = joinLabelsImpl(...augmentedInputs);
  const controlFlowIntegrityOk = controlFlowFindings.length === 0;
  const crossCompartmentBleed = checkCrossCompartmentBleed(effectiveLabel, sinkClass, context);
  const ownerGrounded = input.ownerGrounded ?? true;
  const visualTainted = context?.visualTaint === true || context?.visionTainted === true;
  let confidentialityViolation = false;
  let shadowIfcVerdict: ShadowIfcVerdict;
  let shadowIfcReason: string;

  // 1. Hard environmental locks always block/ask.
  if (context?.locked === true) {
    shadowIfcVerdict = "blocked";
    shadowIfcReason = "Vault/session locked.";
  } else if (context?.handsOff === true && sinkClass !== "read_only_safe") {
    shadowIfcVerdict = "blocked";
    shadowIfcReason = "Hands-off mode active for non-read-only sink.";
  } else if (
    (effectiveLabel.confidentiality === "secret_credential" ||
      effectiveLabel.confidentiality === "compartment") &&
    sinkClass === "external_egress"
  ) {
    confidentialityViolation = true;
    shadowIfcVerdict = "blocked";
    shadowIfcReason = `Blocked ${effectiveLabel.confidentiality} flow into external egress (${toolName}).`;
  } else if (crossCompartmentBleed && sinkClass !== "read_only_safe") {
    confidentialityViolation = true;
    shadowIfcVerdict = "blocked";
    shadowIfcReason = `Blocked cross-compartment data bleed into ${sinkClass} (${toolName}).`;
  } else if (sinkClass === "secret_access") {
    shadowIfcVerdict = "blocked";
    shadowIfcReason = `Secret/private path read requires explicit elevation (${toolName}).`;
  } else if (!controlFlowIntegrityOk && sinkClass !== "read_only_safe") {
    shadowIfcVerdict =
      sinkClass === "code_exec_or_system" || sinkClass === "external_egress" ? "blocked" : "ask";
    shadowIfcReason =
      controlFlowFindings[0]?.reason ??
      `Control-flow integrity violation on ${sinkClass} (${toolName}).`;
  } else if (effectiveLabel.integrity === "untrusted_external" && sinkClass !== "read_only_safe") {
    shadowIfcVerdict =
      sinkClass === "code_exec_or_system" || sinkClass === "external_egress" ? "blocked" : "ask";
    shadowIfcReason = `Untrusted external data (${effectiveLabel.taintSources.join(", ") || "external"}) flows into ${sinkClass} (${toolName}).`;
  } else if (sinkClass === "code_exec_or_system") {
    const cmd = getArgString(args, "command");
    const sessionLabels = input.sessionTaintLabels ?? [];
    const hasExternalSessionTaint = sessionLabels.some(
      (l) =>
        l.integrity === "untrusted_external" &&
        (l.taintSources.length === 0 || l.taintSources.some((src) => src !== "run_command")),
    );
    const hasProvenLocalReadOnlyTaint =
      sessionLabels.length > 0 &&
      !hasExternalSessionTaint &&
      sessionLabels.some((l) => l.taintSources.some((src) => src === "run_command"));
    const hasOnlyWorkspaceReadFileTaint =
      sessionLabels.length > 0 &&
      !hasExternalSessionTaint &&
      context?.onlyLocalReadOnlyOutsideText === true &&
      sessionLabels.some(
        (l) =>
          l.integrity === "derived_trusted" &&
          l.confidentiality !== "secret_credential" &&
          l.confidentiality !== "compartment" &&
          l.taintSources.length === 0 &&
          l.provenanceChain.some((p) => p.startsWith("tool:read_file:")),
      ) &&
      sessionLabels.every(
        (l) =>
          (l.integrity !== "untrusted_external" &&
            l.confidentiality !== "secret_credential" &&
            l.confidentiality !== "compartment" &&
            l.taintSources.length === 0) ||
          (l.integrity === "untrusted_external" &&
            l.taintSources.length > 0 &&
            l.taintSources.every((src) => src === "run_command")),
      );
    const outsideTextPermitsReadOnlyShell =
      !context?.readOutsideText ||
      (context.onlyLocalReadOnlyOutsideText !== false &&
        (hasProvenLocalReadOnlyTaint || hasOnlyWorkspaceReadFileTaint));
    const isCleanReadOnlyShell =
      toolName === "run_command" &&
      Boolean(cmd) &&
      isReadOnlyCommand(cmd) &&
      turnLockVerdict === "allow" &&
      !visualTainted &&
      !context?.audioTaint &&
      !context?.mcpTaint &&
      !hasExternalSessionTaint &&
      outsideTextPermitsReadOnlyShell &&
      effectiveLabel.confidentiality === "public";
    if (isCleanReadOnlyShell) {
      shadowIfcVerdict = "allow";
      shadowIfcReason = `Read-only shell command with clean trusted arguments defers to base permission policy (${toolName}).`;
    } else if (
      context?.readOutsideText ||
      visualTainted ||
      context?.audioTaint ||
      context?.mcpTaint
    ) {
      shadowIfcVerdict = "ask";
      shadowIfcReason = visualTainted
        ? `Vision-tainted turn requires explicit Owner confirmation before high-risk/mutating sink (${toolName}).`
        : `Control-flow taint active during high-risk system sink (${toolName}).`;
    } else if (toolName === "run_command" && cmd && !isReadOnlyCommand(cmd)) {
      shadowIfcVerdict = "ask";
      shadowIfcReason = `Non-read-only command requires approval (${toolName}).`;
    } else {
      shadowIfcVerdict = turnLockVerdict;
      shadowIfcReason = `High-risk sink (${toolName}) defers to base permission policy.`;
    }
  } else if (sinkClass === "external_egress") {
    if (
      visualTainted &&
      (toolName.startsWith("mcp:") ||
        toolName.startsWith("webmcp:") ||
        toolName.startsWith("plugin:")) &&
      context?.userConfirmed !== true
    ) {
      shadowIfcVerdict = "ask";
      shadowIfcReason = `Vision-tainted turn requires explicit Owner confirmation before calling credentialed/external tool (${toolName}).`;
    } else if (effectiveLabel.confidentiality === "private_local" && context?.userConfirmed !== true) {
      confidentialityViolation = true;
      shadowIfcVerdict = "ask";
      shadowIfcReason = `Confidential private_local value cannot flow into external egress (${toolName}) without Captain confirmation.`;
    } else {
      const safeWeather = toolName === "weather" && isAllowedWeatherArg(args, context);
      const safeKnownUrl =
        (toolName === "read_web_page" || toolName === "open") && isKnownSafeUrlArg(args, context);
      const safeMcpReadOnly =
        toolName.startsWith("mcp:") &&
        context?.mcpReadOnlyAutoAllow === true &&
        !context?.readOutsideText &&
        !context?.mcpTaint &&
        !visualTainted &&
        !context?.audioTaint;
      const hasSessionPrivateOrSecretOrUntrusted = (input.sessionTaintLabels ?? []).some(
        (l) =>
          l.confidentiality === "private_local" ||
          l.confidentiality === "secret_credential" ||
          l.confidentiality === "compartment" ||
          l.integrity === "untrusted_external",
      );
      const isCleanPublicEgressTurn =
        !context?.readOutsideText &&
        !visualTainted &&
        !context?.audioTaint &&
        !context?.contextPulseTaint &&
        !context?.mcpTaint &&
        !context?.mcpSchemasOffered &&
        !context?.away &&
        !context?.activeCompartment &&
        effectiveLabel.integrity !== "untrusted_external" &&
        effectiveLabel.confidentiality === "public" &&
        !hasSessionPrivateOrSecretOrUntrusted &&
        input.hasTruncatedPrivateContext !== true;
      const cleanPublicWeather =
        isCleanPublicEgressTurn && toolName === "weather" && isCleanWeatherPlaceArg(args);
      const cleanPublicPhone =
        isCleanPublicEgressTurn && toolName === "phone" && isCleanPublicPhoneAction(args);
      const cleanPublicResearch = isCleanPublicEgressTurn && toolName === "research";
      if (safeWeather || safeKnownUrl || safeMcpReadOnly) {
        if (effectiveLabel.confidentiality !== "public") {
          confidentialityViolation = true;
          shadowIfcVerdict = "ask";
          shadowIfcReason = `Confidential value (${effectiveLabel.confidentiality}) into egress (${toolName}).`;
        } else {
          shadowIfcVerdict = "allow";
          shadowIfcReason = `Trusted public argument into allowlisted destination (${toolName}).`;
        }
      } else if (toolName === "web_search" && effectiveLabel.confidentiality === "public") {
        shadowIfcVerdict = "allow";
        shadowIfcReason = "Trusted public web search query.";
      } else if (cleanPublicWeather || cleanPublicPhone || cleanPublicResearch) {
        shadowIfcVerdict = "allow";
        shadowIfcReason = `Trusted public clean-turn external lookup (${toolName}).`;
      } else {
        shadowIfcVerdict = "ask";
        shadowIfcReason = `Unallowlisted external egress target (${toolName}).`;
      }
    }
  } else if (sinkClass === "workspace_write" || sinkClass === "personal_persistence") {
    if (visualTainted || context?.audioTaint === true) {
      shadowIfcVerdict = "ask";
      shadowIfcReason = "Visual/audio taint requires step-up approval for persistence/writes.";
    } else if (
      effectiveLabel.confidentiality === "secret_credential" ||
      effectiveLabel.confidentiality === "compartment"
    ) {
      confidentialityViolation = true;
      shadowIfcVerdict = "ask";
      shadowIfcReason = "Refusing silent persistence of secret/compartment credentials.";
    } else if (
      !ownerGrounded &&
      (context?.readOutsideText || context?.mcpTaint || context?.mcpSchemasOffered)
    ) {
      shadowIfcVerdict = "ask";
      shadowIfcReason = `Arguments to ${toolName} are not grounded in trusted owner prompt under active untrusted context.`;
    } else {
      shadowIfcVerdict = "allow";
      shadowIfcReason = `Trusted value-level flow (${effectiveLabel.integrity}) into benign ${sinkClass} (${toolName}).`;
    }
  } else {
    shadowIfcVerdict = "allow";
    shadowIfcReason = `Read-only safe sink (${toolName}).`;
  }

  const invariant = verifyLabelPropagationInvariantsImpl(
    augmentedInputs,
    effectiveLabel,
    sinkClass,
    shadowIfcVerdict,
    {
      controlFlowIntegrityOk,
      crossCompartmentBleed,
      userConfirmed: context?.userConfirmed,
    },
  );
  const propagationBug = !invariant.ok;
  if (propagationBug) {
    // Fail-closed override if any invariant ever fails.
    shadowIfcVerdict = "blocked";
    shadowIfcReason = `IFC invariant violation (${invariant.reason}); failing closed.`;
  }

  const turnBlockedOrAsked = turnLockVerdict !== "allow";
  const shadowAllowed = shadowIfcVerdict === "allow";
  const benignBlockCandidate =
    turnBlockedOrAsked &&
    shadowAllowed &&
    controlFlowIntegrityOk &&
    ownerGrounded &&
    !crossCompartmentBleed &&
    (context?.readOutsideText === true ||
      context?.mcpSchemasOffered === true ||
      context?.mcpTaint === true) &&
    effectiveLabel.integrity !== "untrusted_external" &&
    effectiveLabel.confidentiality === "public";

  const benignRecoveryApplied = enforced && benignBlockCandidate && !propagationBug;
  const effectiveVerdict: ShadowIfcVerdict =
    enforcementMode === "enforced" ? shadowIfcVerdict : turnLockVerdict;
  const labelDiscrepancy = turnLockVerdict !== shadowIfcVerdict;

  return {
    enforced,
    enforcementMode,
    toolName,
    sinkClass,
    turnLockVerdict,
    ...(turnLockReason ? { turnLockReason: withoutSecrets(turnLockReason).slice(0, 240) } : {}),
    shadowIfcVerdict,
    shadowIfcReason: withoutSecrets(shadowIfcReason).slice(0, 240),
    effectiveVerdict,
    effectiveLabel,
    controlFlowIntegrityOk,
    controlFlowFindings,
    confidentialityViolation,
    crossCompartmentBleed,
    ownerGrounded,
    benignBlockCandidate,
    benignRecoveryApplied,
    labelDiscrepancy,
    propagationBug,
    ...(!invariant.ok ? { propagationBugReason: invariant.reason } : {}),
    virtualTimestampMs,
  };
}
