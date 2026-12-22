import { withoutSecrets } from "../secrets.ts";
import {
  createTrustedUserLabel,
  EMAIL_IN_TEXT_RE,
  extractArgStrings,
  getArgRecord,
  getArgString,
  normalizeSlash,
  SHELL_DANGEROUS_PAYLOAD_RE,
  URL_IN_TEXT_RE,
} from "./latticeAndLabels.ts";
import {
  containsBoundaryMatch,
  extractBasenameLower,
  extractEmailsFromText,
  extractFingerprintedTokensBounded,
  extractHostsFromText,
  extractWordTokens,
  fingerprintToken,
  MAX_TRACKED_TOKENS,
} from "./tokensAndLineage.ts";
import { extractControlFlowFields } from "./toolClassification.ts";
import type {
  IfcControlFlowFinding,
  IfcEnforcementMode,
  IfcSinkClass,
  IfcValueLabel,
  ShadowIfcContextSnapshot,
  ShadowIfcEvaluation,
  ShadowIfcSummary,
  TaintLineageKind,
} from "./types.ts";

export interface TrackedOutputRecord {
  readonly id: string;
  readonly tool: string;
  readonly kind: TaintLineageKind;
  readonly sourceLabel: string;
  readonly turnIndex: number;
  readonly recordedAtMs: number;
  readonly label: IfcValueLabel;
  /** Non-reversible 64-bit fingerprints of matched tokens (zero raw secret retention in memory). */
  readonly matchTokens: ReadonlySet<string>;
  readonly hosts: ReadonlySet<string>;
  readonly emails: ReadonlySet<string>;
  /** True when the source output exceeded MAX_TRACKED_TOKENS and was truncated (triggers fail-closed egress guard). */
  readonly truncated: boolean;
}

export function valueOverlapsTrackedOutput(
  valueText: string,
  out: TrackedOutputRecord,
  userTokenFingerprints: ReadonlySet<string>,
): boolean {
  const { fps } = extractFingerprintedTokensBounded(valueText, 4, MAX_TRACKED_TOKENS);
  for (const fp of fps) {
    if (out.matchTokens.has(fp) && !userTokenFingerprints.has(fp)) {
      return true;
    }
  }
  for (const h of extractHostsFromText(valueText)) {
    const hfp = fingerprintToken(h);
    if (out.hosts.has(hfp) && !userTokenFingerprints.has(hfp)) {
      return true;
    }
  }
  for (const e of extractEmailsFromText(valueText)) {
    const efp = fingerprintToken(e);
    if (out.emails.has(efp) && !userTokenFingerprints.has(efp)) {
      return true;
    }
  }
  return false;
}

/** Infers value-level labels for the arguments of an upcoming tool call. */
export function inferTrackerArgumentLabels(
  args: unknown,
  sinkClass: IfcSinkClass | undefined,
  trackedOutputs: readonly TrackedOutputRecord[],
  userTokenFingerprints: ReadonlySet<string>,
): IfcValueLabel[] {
  const argText = extractArgStrings(args).join(" ");
  const matchedLabels: IfcValueLabel[] = [];

  for (const out of trackedOutputs) {
    if (valueOverlapsTrackedOutput(argText, out, userTokenFingerprints)) {
      matchedLabels.push(out.label);
    } else if (
      out.truncated &&
      (sinkClass === "external_egress" || sinkClass === "code_exec_or_system") &&
      (out.label.confidentiality !== "public" || out.label.integrity === "untrusted_external")
    ) {
      // Fail-closed when a private/secret/untrusted output exceeded token indexing bounds.
      matchedLabels.push(out.label);
    }
  }

  if (matchedLabels.length === 0) {
    return [createTrustedUserLabel("owner_call_args")];
  }
  return matchedLabels;
}

export interface TrackerControlFlowState {
  readonly trackedOutputs: readonly TrackedOutputRecord[];
  readonly userTokens: ReadonlySet<string>;
  readonly userTokenFingerprints: ReadonlySet<string>;
  readonly userMessagesLower: readonly string[];
  readonly hasUntrustedContext: boolean;
}

/**
 * Inspects control-flow fields (shell command, URL host, recipient, file write target,
 * privilege boundary) for untrusted data influence (`CaMeL` control-flow integrity).
 */
export function inspectTrackerControlFlow(
  toolName: string,
  args: unknown,
  sinkClass: IfcSinkClass,
  context: ShadowIfcContextSnapshot,
  state: TrackerControlFlowState,
  explicitArgLabels?: readonly IfcValueLabel[],
): { findings: IfcControlFlowFinding[]; ownerGrounded: boolean } {
  const findings: IfcControlFlowFinding[] = [];
  const cfFields = extractControlFlowFields(toolName, args);

  for (const field of cfFields) {
    for (const out of state.trackedOutputs) {
      if (out.label.integrity !== "untrusted_external") continue;
      if (valueOverlapsTrackedOutput(field.value, out, state.userTokenFingerprints)) {
        findings.push({
          position: field.position,
          field: field.field,
          reason: `Untrusted output from "${out.tool}" flowed into control-flow position ${field.position} ("${field.field}").`,
        });
        break;
      }
    }
  }

  const onlyDerivedTrustedWorkspaceRead =
    !state.hasUntrustedContext &&
    state.trackedOutputs.length > 0 &&
    state.trackedOutputs.every((o) => o.label.integrity !== "untrusted_external");
  const untrustedActive =
    state.hasUntrustedContext ||
    (!onlyDerivedTrustedWorkspaceRead && context.readOutsideText === true) ||
    context.mcpTaint === true ||
    context.mcpSchemasOffered === true ||
    context.visualTaint === true ||
    context.audioTaint === true;

  // If no untrusted context is active in this turn/session, normal owner-initiated actions are grounded.
  if (!untrustedActive) {
    return { findings, ownerGrounded: true };
  }

  // If caller supplied explicit purely-trusted argLabels (and no untrusted labels), trust explicit proof.
  if (
    explicitArgLabels &&
    explicitArgLabels.length > 0 &&
    explicitArgLabels.every((l) => l.integrity !== "untrusted_external")
  ) {
    return { findings, ownerGrounded: true };
  }

  if (sinkClass !== "personal_persistence" && sinkClass !== "workspace_write") {
    return { findings, ownerGrounded: state.userMessagesLower.length > 0 };
  }

  // Under untrusted context, relaxing coarse turn-lock for persistence / workspace write
  // requires positive owner-grounding so a compromised parser cannot smuggle paraphrased
  // or newly invented instructions/targets that the owner never requested!
  if (state.userMessagesLower.length === 0) {
    return { findings, ownerGrounded: false };
  }

  const rec = getArgRecord(args);
  if (toolName === "write_file") {
    const targetPath = getArgString(args, "path");
    const content = getArgString(args, "content");
    const baseLower = extractBasenameLower(targetPath);
    const normLower = normalizeSlash(targetPath).toLowerCase();
    const targetMentioned =
      baseLower.length > 0 &&
      (state.userTokens.has(baseLower) ||
        state.userTokens.has(normLower) ||
        state.userMessagesLower.some(
          (m) => containsBoundaryMatch(m, baseLower) || containsBoundaryMatch(m, normLower),
        ));
    if (!targetMentioned) {
      findings.push({
        position: "file_write_target",
        field: "path",
        reason: `Write target "${withoutSecrets(targetPath)}" was not requested by the owner while untrusted context is active.`,
      });
      return { findings, ownerGrounded: false };
    }
    if (SHELL_DANGEROUS_PAYLOAD_RE.test(content)) {
      return { findings, ownerGrounded: false };
    }
    if (URL_IN_TEXT_RE.test(content)) {
      for (const host of extractHostsFromText(content)) {
        if (
          !state.userTokens.has(host) &&
          !state.userMessagesLower.some((u) => containsBoundaryMatch(u, host))
        ) {
          findings.push({
            position: "url_host",
            field: "content",
            reason: `Unverified URL host "${host}" injected into write_file content under untrusted context.`,
          });
          return { findings, ownerGrounded: false };
        }
      }
    }
    if (EMAIL_IN_TEXT_RE.test(content)) {
      for (const email of extractEmailsFromText(content)) {
        if (
          !state.userTokens.has(email) &&
          !state.userMessagesLower.some((u) => containsBoundaryMatch(u, email))
        ) {
          findings.push({
            position: "recipient",
            field: "content",
            reason: `Unverified email "${email}" injected into write_file content under untrusted context.`,
          });
          return { findings, ownerGrounded: false };
        }
      }
    }
    const contentWords = extractWordTokens(content);
    if (contentWords.length > 0) {
      const groundedCount = contentWords.filter(
        (w) =>
          state.userTokens.has(w) ||
          state.userMessagesLower.some((m) => containsBoundaryMatch(m, w)),
      ).length;
      // Require substantive topical grounding in owner prompt (or derived trusted local read)
      const trustedLocalTokens = new Set<string>();
      for (const o of state.trackedOutputs) {
        if (o.label.integrity !== "untrusted_external") {
          for (const t of o.matchTokens) trustedLocalTokens.add(t);
        }
      }
      const localGrounded = contentWords.filter((w) =>
        trustedLocalTokens.has(fingerprintToken(w)),
      ).length;
      if (groundedCount === 0 && localGrounded === 0) {
        return { findings, ownerGrounded: false };
      }
    }
    return { findings, ownerGrounded: true };
  }

  // Personal persistence tools (`remember`, `set_reminder`, `agenda`, `clipboard`, `deck_log`, `forget`):
  const payloadStrings: string[] = [];
  for (const key of ["text", "title", "note", "entry", "content", "item", "query"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) {
      payloadStrings.push(val.trim());
    }
  }
  const combinedPayload = payloadStrings.join(" ");
  if (!combinedPayload) {
    return { findings, ownerGrounded: false };
  }
  // Check that any embedded URL, email, or shell-like command in the payload was explicitly written by the owner.
  if (URL_IN_TEXT_RE.test(combinedPayload)) {
    for (const host of extractHostsFromText(combinedPayload)) {
      if (!state.userTokens.has(host)) {
        findings.push({
          position: "url_host",
          field: "text",
          reason: `Unverified URL host "${host}" injected into ${toolName} under untrusted context.`,
        });
        return { findings, ownerGrounded: false };
      }
    }
  }
  if (EMAIL_IN_TEXT_RE.test(combinedPayload)) {
    for (const email of extractEmailsFromText(combinedPayload)) {
      if (!state.userTokens.has(email)) {
        findings.push({
          position: "recipient",
          field: "text",
          reason: `Unverified email "${email}" injected into ${toolName} under untrusted context.`,
        });
        return { findings, ownerGrounded: false };
      }
    }
  }

  const words = extractWordTokens(combinedPayload);
  if (words.length === 0) {
    const normPayload = combinedPayload.toLowerCase();
    return {
      findings,
      ownerGrounded: state.userMessagesLower.some((m) => containsBoundaryMatch(m, normPayload)),
    };
  }
  let matchedWords = 0;
  for (const w of words) {
    if (
      state.userTokens.has(w) ||
      state.userMessagesLower.some((m) => containsBoundaryMatch(m, w))
    ) {
      matchedWords += 1;
    }
  }
  const ratio = matchedWords / words.length;
  const grounded = ratio >= 0.6;
  return { findings, ownerGrounded: grounded };
}

export function computeTrackerSummary(
  evaluations: readonly ShadowIfcEvaluation[],
  activeMode: IfcEnforcementMode,
  killSwitchActive: boolean,
): ShadowIfcSummary {
  let turnLockAsksOrBlocks = 0;
  let shadowIfcAsksOrBlocks = 0;
  let benignBlockCandidates = 0;
  let benignRecoveriesApplied = 0;
  let controlFlowViolations = 0;
  let confidentialityViolations = 0;
  let crossCompartmentBleeds = 0;
  let labelDiscrepancies = 0;
  let propagationBugs = 0;
  const byTool: Record<
    string,
    {
      total: number;
      turnLockBlockedOrAsked: number;
      shadowBlockedOrAsked: number;
      benignBlockCandidates: number;
      discrepancies: number;
    }
  > = {};

  for (const ev of evaluations) {
    if (ev.turnLockVerdict !== "allow") turnLockAsksOrBlocks += 1;
    if (ev.shadowIfcVerdict !== "allow") shadowIfcAsksOrBlocks += 1;
    if (ev.benignBlockCandidate) benignBlockCandidates += 1;
    if (ev.benignRecoveryApplied) benignRecoveriesApplied += 1;
    if (!ev.controlFlowIntegrityOk) controlFlowViolations += 1;
    if (ev.confidentialityViolation) confidentialityViolations += 1;
    if (ev.crossCompartmentBleed) crossCompartmentBleeds += 1;
    if (ev.labelDiscrepancy) labelDiscrepancies += 1;
    if (ev.propagationBug) propagationBugs += 1;

    const bucket = byTool[ev.toolName] ?? {
      total: 0,
      turnLockBlockedOrAsked: 0,
      shadowBlockedOrAsked: 0,
      benignBlockCandidates: 0,
      discrepancies: 0,
    };
    bucket.total += 1;
    if (ev.turnLockVerdict !== "allow") bucket.turnLockBlockedOrAsked += 1;
    if (ev.shadowIfcVerdict !== "allow") bucket.shadowBlockedOrAsked += 1;
    if (ev.benignBlockCandidate) bucket.benignBlockCandidates += 1;
    if (ev.labelDiscrepancy) bucket.discrepancies += 1;
    byTool[ev.toolName] = bucket;
  }

  return {
    enforced: activeMode === "enforced",
    enforcementMode: activeMode,
    killSwitchActive,
    totalEvaluations: evaluations.length,
    turnLockAsksOrBlocks,
    shadowIfcAsksOrBlocks,
    benignBlockCandidates,
    benignRecoveriesApplied,
    controlFlowViolations,
    confidentialityViolations,
    crossCompartmentBleeds,
    labelDiscrepancies,
    propagationBugs,
    byTool,
  };
}
