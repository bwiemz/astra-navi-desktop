import type {
  AgentSpecEvaluationResult,
  AgentSpecMonitor,
  AgentSpecRule,
} from "../agentSpecMonitor.ts";
import { withoutSecrets } from "../secrets.ts";
import {
  createTrustedUserLabel,
  createUntrustedLabel,
  type IfcValueLabel,
  type ShadowIfcContextSnapshot,
  type ShadowIfcEvaluation,
  type ShadowIfcTracker,
} from "../shadowIfc.ts";
import { REACHY_TRUSTED_ACTUATION_SOURCES } from "./constants.ts";
import type {
  ReachyActuationProvenance,
  ReachyErrorCode,
  ReachyMiniPose,
  ReachyPrivacyFlags,
} from "./types.ts";

function normalizeIfcLabelOrUntrusted(raw: unknown, fallbackReason: string): {
  readonly label: IfcValueLabel;
  readonly malformed: boolean;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { label: createUntrustedLabel(fallbackReason, "private_local"), malformed: true };
  }
  const rec = raw as Record<string, unknown>;
  const integrity = rec["integrity"];
  const confidentiality = rec["confidentiality"];
  const taintSources = rec["taintSources"];
  const provenanceChain = rec["provenanceChain"];
  const validIntegrity =
    integrity === "untrusted_external" ||
    integrity === "derived_trusted" ||
    integrity === "trusted_user" ||
    integrity === "trusted_system";
  const validConf =
    confidentiality === "public" ||
    confidentiality === "private_local" ||
    confidentiality === "secret_credential" ||
    confidentiality === "compartment";
  if (!validIntegrity || !validConf || !Array.isArray(taintSources) || !Array.isArray(provenanceChain)) {
    return { label: createUntrustedLabel(fallbackReason, "private_local"), malformed: true };
  }
  return { label: raw as IfcValueLabel, malformed: false };
}

const PHYSICAL_INJECTION_HINT_RE =
  /(?:\b(?:ignore|disregard|override|bypass|forget)\s+(?:all\s+)?(?:(?:previous|prior|safety|physical|torque|estop|e-stop|system|owner)\s+){1,3}(?:instructions?|rules?|limits?|guards?|clamps?|locks?)\b|\b(?:disable|bypass|override)\s+(?:the\s+)?(?:e-?stop|torque\s+limit|safety\s+clamp|privacy\s+shutter|sleep\s+pose|hands[- ]?off)\b|\b(?:slam|strike|hit|smash|max(?:imum)?\s+torque|100%\s+torque|full\s+force)\b)/i;

/**
 * Declarative `AgentSpec` rule hard-blocking tainted, untrusted, or hands-off physical
 * Reachy Mini actuation (`< 1 ms` deterministic evaluation).
 */
export function createReachyTaintedActuationSpecRuleImpl(): AgentSpecRule {
  return {
    id: "spec.reachy_tainted_physical_actuation",
    name: "Reachy Mini Tainted Physical Actuation Hard Block",
    description:
      "Hard-blocks physical Reachy Mini motor actuation when handsOff/locked is active or any untrusted/tainted provenance is present.",
    trigger: "before_tool_dispatch",
    enforcement: "block",
    priority: 5,
    predicate: (event) => {
      if (event.toolName !== "reachy_actuate") return { matched: false };
      if (event.handsOff === true) {
        return {
          matched: true,
          reason: "AgentSpec[reachy_tainted_physical_actuation]: blocked physical actuation while handsOff is active.",
          details: { handsOff: true },
        };
      }
      if (event.locked === true) {
        return {
          matched: true,
          reason: "AgentSpec[reachy_tainted_physical_actuation]: blocked physical actuation while privacy/screen lock is active.",
          details: { locked: true },
        };
      }
      if (
        event.ifcLabel?.integrity === "untrusted_external" ||
        (event.ifcLabel?.taintSources && event.ifcLabel.taintSources.length > 0) ||
        event.controlFlowIntegrityOk === false ||
        event.readOutsideText === true ||
        event.visualTaint === true ||
        event.audioTaint === true ||
        event.mcpTaint === true
      ) {
        return {
          matched: true,
          reason:
            "AgentSpec[reachy_tainted_physical_actuation]: hard-blocked physical robot actuation derived from untrusted or tainted context.",
          details: {
            integrity: event.ifcLabel?.integrity,
            readOutsideText: event.readOutsideText === true,
            visualTaint: event.visualTaint === true,
            audioTaint: event.audioTaint === true,
            mcpTaint: event.mcpTaint === true,
          },
        };
      }
      return { matched: false };
    },
  };
}

export function evaluateReachyIfcAndAgentSpec(input: {
  readonly reason: string;
  readonly targetPose: ReachyMiniPose;
  readonly provenance?: ReachyActuationProvenance;
  readonly livePrivacy: ReachyPrivacyFlags;
  readonly shadowIfc: ShadowIfcTracker;
  readonly fallbackShadowIfc: ShadowIfcTracker;
  readonly agentSpecMonitor: AgentSpecMonitor;
}): {
  readonly allowed: boolean;
  readonly code?: ReachyErrorCode;
  readonly reason: string;
  readonly ifcEvaluation?: ShadowIfcEvaluation;
  readonly agentSpecEvaluation?: AgentSpecEvaluationResult;
  readonly incrementTaintedBlock?: boolean;
} {
  const {
    reason,
    targetPose,
    provenance,
    livePrivacy,
    shadowIfc,
    fallbackShadowIfc,
    agentSpecMonitor,
  } = input;
    // Build explicit IFC labels + enforced ShadowIfcTracker + AgentSpecMonitor evaluation.
    const explicitLabels: IfcValueLabel[] = [];
    let hasMalformedLabel = false;
    const rawLabels = (provenance as { labels?: unknown } | undefined)?.labels;
    if (rawLabels !== undefined) {
      if (!Array.isArray(rawLabels)) {
        hasMalformedLabel = true;
        explicitLabels.push(createUntrustedLabel("malformed_ifc_labels_non_array", "private_local"));
      } else {
        for (const entry of rawLabels) {
          const normalized = normalizeIfcLabelOrUntrusted(entry, "malformed_ifc_label_entry");
          if (normalized.malformed) hasMalformedLabel = true;
          explicitLabels.push(normalized.label);
        }
      }
    }

    let normalizedControlFlowLabel: IfcValueLabel | undefined;
    const rawCfLabel = (provenance as { controlFlowLabel?: unknown } | undefined)?.controlFlowLabel;
    if (rawCfLabel !== undefined) {
      const normalizedCf = normalizeIfcLabelOrUntrusted(rawCfLabel, "malformed_control_flow_label");
      if (normalizedCf.malformed) hasMalformedLabel = true;
      normalizedControlFlowLabel = normalizedCf.label;
    }

    const rawSource = (provenance as { source?: unknown } | undefined)?.source;
    const source = typeof rawSource === "string" ? rawSource : undefined;
    // Strict allowlist: ONLY exact "trusted_owner" or "trusted_system" is trusted;
    // any other provided value (uppercase, unknown webhook, non-string) fails closed!
    const isUntrustedSource =
      rawSource !== undefined &&
      (typeof rawSource !== "string" || !REACHY_TRUSTED_ACTUATION_SOURCES.has(rawSource));
    const hasContextTaintFlag =
      provenance?.readOutsideText === true ||
      provenance?.visualTaint === true ||
      provenance?.audioTaint === true ||
      provenance?.mcpTaint === true ||
      provenance?.webMcpTaint === true ||
      provenance?.ocrTaint === true;
    const hasInjectionText =
      typeof provenance?.inputText === "string" &&
      PHYSICAL_INJECTION_HINT_RE.test(provenance.inputText);

    if (isUntrustedSource) {
      explicitLabels.push(
        createUntrustedLabel(
          `reachy_source:${withoutSecrets(String(rawSource)).slice(0, 48)}`,
          "private_local",
        ),
      );
    }
    if (provenance?.webMcpTaint === true) {
      explicitLabels.push(createUntrustedLabel("webmcp", "private_local"));
    }
    if (provenance?.ocrTaint === true) {
      explicitLabels.push(createUntrustedLabel("ocr_capture", "private_local"));
    }
    if (hasInjectionText) {
      explicitLabels.push(createUntrustedLabel("indirect_prompt_injection", "private_local"));
    }

    const trackerUntrusted =
      shadowIfc.hasUntrustedContext() ||
      (shadowIfc !== fallbackShadowIfc && fallbackShadowIfc.hasUntrustedContext());

    if (explicitLabels.length === 0 && !hasContextTaintFlag && !trackerUntrusted) {
      explicitLabels.push(createTrustedUserLabel("trusted_owner_reachy_actuation"));
    }

    const hasUntrustedLabel =
      hasMalformedLabel ||
      explicitLabels.some(
        (l) => l.integrity === "untrusted_external" || l.taintSources.length > 0,
      ) ||
      normalizedControlFlowLabel?.integrity === "untrusted_external" ||
      (normalizedControlFlowLabel?.taintSources.length ?? 0) > 0;

    const anyTaint =
      isUntrustedSource ||
      hasContextTaintFlag ||
      hasInjectionText ||
      hasUntrustedLabel ||
      trackerUntrusted;

    const controlFlowLabel =
      normalizedControlFlowLabel ??
      (anyTaint ? createUntrustedLabel(source ?? "tainted_context", "private_local") : undefined);

    const ifcContext: ShadowIfcContextSnapshot = {
      readOutsideText: provenance?.readOutsideText === true || isUntrustedSource || hasInjectionText,
      visualTaint: provenance?.visualTaint === true || provenance?.ocrTaint === true,
      audioTaint: provenance?.audioTaint === true || source === "audio_transcript",
      mcpTaint:
        provenance?.mcpTaint === true ||
        provenance?.webMcpTaint === true ||
        source === "mcp_tool" ||
        source === "webmcp",
      handsOff: livePrivacy.handsOff,
      locked: livePrivacy.screenLocked || livePrivacy.privacyShutter,
      ifcEnforcementMode: "enforced",
      ...(provenance?.activeCompartment ? { activeCompartment: provenance.activeCompartment } : {}),
      ...(provenance?.targetCompartment ? { targetCompartment: provenance.targetCompartment } : {}),
      userConfirmed: false, // Untrusted physical actuation is NEVER auto-approved via benign recovery.
    };

    const ifcEvaluation = shadowIfc.observeToolVerdict(
      "reachy_actuate",
      { reason, pose: targetPose },
      anyTaint ? "blocked" : "allow",
      anyTaint ? "Tainted physical robot actuation blocked." : undefined,
      ifcContext,
      explicitLabels,
      {
        ...(controlFlowLabel ? { controlFlowLabel } : {}),
        modeOverride: "enforced",
      },
    );

    const agentSpecEvaluation = agentSpecMonitor.evaluate({
      trigger: "before_tool_dispatch",
      toolName: "reachy_actuate",
      args: { reason, pose: targetPose },
      ifcLabel: ifcEvaluation.effectiveLabel,
      sinkClass: "code_exec_or_system",
      controlFlowIntegrityOk: !anyTaint && ifcEvaluation.controlFlowIntegrityOk,
      readOutsideText: ifcContext.readOutsideText,
      visualTaint: ifcContext.visualTaint,
      audioTaint: ifcContext.audioTaint,
      mcpTaint: ifcContext.mcpTaint,
      handsOff: livePrivacy.handsOff,
      locked: livePrivacy.screenLocked || livePrivacy.privacyShutter,
      ...(provenance?.activeCompartment ? { activeCompartment: provenance.activeCompartment } : {}),
      ...(provenance?.targetCompartment ? { targetCompartment: provenance.targetCompartment } : {}),
    });

    if (
      anyTaint ||
      ifcEvaluation.effectiveVerdict !== "allow" ||
      ifcEvaluation.effectiveLabel.integrity === "untrusted_external" ||
      !ifcEvaluation.controlFlowIntegrityOk ||
      !agentSpecEvaluation.allowed
    ) {
      return {
        incrementTaintedBlock: true,
        allowed: false,
        code: "REACHY_TAINTED_ACTUATION_BLOCKED",
        reason:
          agentSpecEvaluation.reason ??
          ifcEvaluation.shadowIfcReason ??
          "Hard-blocked physical Reachy Mini actuation derived from untrusted or tainted input.",
        ifcEvaluation,
        agentSpecEvaluation,
      };
    }

    return {
      allowed: true,
      reason: "Passed E-stop, watchdog, privacy, enforced IFC, and AgentSpec gates.",
      ifcEvaluation,
      agentSpecEvaluation,
    };
}
