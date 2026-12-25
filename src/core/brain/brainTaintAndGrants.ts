import { CLOCK_MARK } from "../clock.ts";
import { EARLIER_MARK } from "../compaction.ts";
import { RAPPORT_MARK } from "../companionState.ts";
import { CONTEXT_PULSE_MARK } from "../contextPulse.ts";
import {
  type CapabilityGrant,
  CapabilityGrantStore,
  type IssueCapabilityGrantInput,
} from "../capabilityGrants.ts";
import type { CostAuditLog } from "../costAudit.ts";
import type { DataRoutingPolicy } from "../dataRoutingPolicy.ts";
import type { CausalDryRunner } from "../dryRun.ts";
import { evaluateAiChaperoneReply } from "../evidenceStancePolicy.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { INTERRUPTION_MARK } from "../interruptionRecord.ts";
import { MoodStream } from "../moodStream.ts";
import {
  consentRequiredMessage,
  OffMachineRefusedError,
  type ModelCallPurpose,
} from "../modelCallGate.ts";
import type { OfflineCoordinator } from "../offlineCoordinator.ts";
import { offMachineConsentKey, type InferenceScope } from "../openaiBackend.ts";
import { AWAY_MARK, EVENT_MARK, FORM_MARK, NOTES_MARK, VOICE_MARK } from "../persona.ts";
import { TOOLS } from "../permissions.ts";
import type { QuarantinedReader } from "../quarantinedReader.ts";
import type { VisualCaptureTarget } from "../riskRules.ts";
import { formatPlainEnglishTaintLineage, type TaintLineageSnapshot } from "../shadowIfc.ts";
import type { SnapshotUndoManager } from "../snapshotUndo.ts";
import { TONE_MARK } from "../voice/expressiveAudio.ts";
import { SCREEN_MARK } from "../watch.ts";
import { noteScreenSeen } from "../agentTools.ts";
import { splitHistoryExchanges } from "./brainHelpers.ts";
import type { BrainTurnRuntime } from "./brainTurnRuntime.ts";
import type { TaintSnapshot } from "./brainTypes.ts";
import type { ToldInWords } from "../toldInWords.ts";

/** Creates the `MoodStream` wired to `brain`'s `AgentSpecMonitor`, AI Chaperone, and side marks. */
export function createBrainMoodStream(brain: BrainTurnRuntime): MoodStream {
  return new MoodStream(
    {
      text: (delta) => {
        const specReply = brain.agentSpecMonitor.evaluate({
          trigger: "before_reply_emission",
          replyText: delta,
          readOutsideText: brain.readOutsideText,
          visualTaint: brain.visualTaint !== null,
          audioTaint: brain.audioTaint,
          mcpTaint: brain.mcpTaint,
        });
        const specSafe =
          specReply.action === "sanitize" && typeof specReply.sanitizedText === "string"
            ? specReply.sanitizedText
            : delta;
        const chaperoneDelta = evaluateAiChaperoneReply(specSafe, { requestedMirrorGain: 0 });
        if (chaperoneDelta.blocked) {
          brain.lastChaperoneEvaluation = chaperoneDelta;
        }
        const safeDelta = chaperoneDelta.blocked ? chaperoneDelta.replyText : specSafe;
        brain.stillThinkingNote?.end();
        brain.openReply();
        brain.replyDelta(safeDelta);
      },
      mood: (mood) => brain.deps.emit({ type: "mood", mood }),
    },
    {
      singleMoodPerTurn: true,
      sideMarks: [
        CLOCK_MARK,
        SCREEN_MARK,
        NOTES_MARK,
        INTERRUPTION_MARK,
        RAPPORT_MARK,
        TONE_MARK,
        CONTEXT_PULSE_MARK,
        EVENT_MARK,
        AWAY_MARK,
        VOICE_MARK,
        EARLIER_MARK,
        FORM_MARK,
        "[Verified Outcome Ledger",
        ...Object.values(TOOLS).map((name) => `[${name}]`),
      ],
    },
  );
}

/** Attaches or updates M3 Trust & Safety services on `brain`. */
export function attachBrainSafetyServices(
  brain: BrainTurnRuntime,
  services: {
    capabilityGrants?: CapabilityGrantStore;
    quarantinedReader?: QuarantinedReader;
    snapshotUndo?: SnapshotUndoManager;
    costAudit?: CostAuditLog;
    dryRunner?: CausalDryRunner;
    dryRunMode?: boolean;
    exclusionPolicy?: ExclusionPolicy;
    dataRoutingPolicy?: DataRoutingPolicy;
    offlineCoordinator?: OfflineCoordinator;
  },
): void {
  if (services.capabilityGrants !== undefined) brain.capabilityGrants = services.capabilityGrants;
  if (services.quarantinedReader !== undefined) brain.quarantinedReader = services.quarantinedReader;
  if (services.snapshotUndo !== undefined) brain.snapshotUndo = services.snapshotUndo;
  if (services.costAudit !== undefined) brain.costAudit = services.costAudit;
  if (services.dryRunner !== undefined) brain.dryRunner = services.dryRunner;
  if (services.dryRunMode !== undefined) brain.dryRunMode = services.dryRunMode;
  if (services.exclusionPolicy !== undefined) brain.exclusionPolicy = services.exclusionPolicy;
  if (services.dataRoutingPolicy !== undefined) brain.dataRoutingPolicy = services.dataRoutingPolicy;
  if (services.offlineCoordinator !== undefined) {
    brain.offlineCoordinator = services.offlineCoordinator;
  }
}

/** Live server-side grant-issuance context (`SA-5b`). */
export function getBrainGrantIssuanceContext(brain: BrainTurnRuntime): {
  away: boolean;
  handsOff: boolean;
  readOutsideText: boolean;
  audioTaint: boolean;
  contextPulseTaint: boolean;
  visualTaint: boolean;
  mcpTaint: boolean;
} {
  return {
    away: brain.turnAway,
    handsOff: brain.deps.config.value.handsOff === true,
    readOutsideText: brain.readOutsideText,
    audioTaint: brain.audioTaint,
    contextPulseTaint: brain.contextPulseTaint,
    visualTaint:
      brain.visualTaint !== null || brain.deps.desktop?.sight?.isVisuallyTainted?.() === true,
    mcpTaint: brain.mcpTaint || brain.turnTools.some((rec) => rec.tool.startsWith("mcp:")),
  };
}

/** Captures every restriction currently latched on `brain`. */
export function getBrainTaintSnapshot(brain: BrainTurnRuntime): TaintSnapshot {
  const live = brain.getGrantIssuanceContext();
  return {
    readOutsideText: live.readOutsideText,
    nonPulseOutsideText: brain.nonPulseOutsideText,
    nonPulseLanHandoffBlocked: brain.nonPulseLanHandoffBlocked,
    lanOwnerHandoffBlocked:
      brain.lanOwnerHandoffBlocked || brain.deps.engine.isLanOwnerHandoffBlocked?.() === true,
    visualTaint: live.visualTaint,
    visualTaintSource: brain.visualTaint?.source ?? null,
    audioTaint: live.audioTaint,
    contextPulseTaint: live.contextPulseTaint,
    mcpTaint: live.mcpTaint,
    exclusionPolicyHit: brain.exclusionPolicyHit,
    cloudEgressBlocked:
      brain.sessionReadLocalOnly || brain.deps.engine.isSessionLocalOnly?.() === true,
    untrustedLocalOnly: brain.sessionReadUntrustedLocalOnly,
    localOnlySources: [...brain.sessionLocalOnlySources],
  };
}

/** Monotonically latches a snapshot's taint restrictions onto `brain` (never lifts one). */
export function latchBrainTaint(brain: BrainTurnRuntime, taint: TaintSnapshot): void {
  if (taint.readOutsideText) brain.readOutsideText = true;
  if (taint.nonPulseOutsideText) brain.nonPulseOutsideText = true;
  if (taint.nonPulseLanHandoffBlocked) brain.nonPulseLanHandoffBlocked = true;
  if (taint.lanOwnerHandoffBlocked) brain.lanOwnerHandoffBlocked = true;
  if (taint.visualTaint && brain.visualTaint === null) {
    brain.visualTaint = { source: taint.visualTaintSource ?? "an earlier turn" };
  }
  if (taint.audioTaint) brain.audioTaint = true;
  if (taint.contextPulseTaint) brain.contextPulseTaint = true;
  if (taint.mcpTaint) brain.mcpTaint = true;
  if (taint.exclusionPolicyHit) brain.exclusionPolicyHit = true;
  if (taint.untrustedLocalOnly) brain.sessionReadUntrustedLocalOnly = true;
  for (const source of taint.localOnlySources) brain.sessionLocalOnlySources.add(source);
  if (taint.cloudEgressBlocked) {
    brain.sessionReadLocalOnly = true;
    brain.deps.engine.markSessionLocalOnly?.({ cloudOnly: !taint.lanOwnerHandoffBlocked });
  }
}

/** Issues a capability grant bound to live server-side taint/handsOff/away context. */
export function grantBrainCapability(
  brain: BrainTurnRuntime,
  input: Omit<IssueCapabilityGrantInput, "taskId"> & { taskId?: string },
): CapabilityGrant {
  brain.capabilityGrants ??= new CapabilityGrantStore({ home: brain.deps.environment.home });
  const taskId = input.taskId ?? brain.activeTaskId;
  const live = brain.getGrantIssuanceContext();
  const grant = brain.capabilityGrants.issue({
    home: brain.deps.environment.home,
    workspace: brain.deps.environment.workspace,
    principal: brain.principal,
    ...input,
    taskId,
    ...(live.away || input.away === true ? { away: true } : {}),
    ...(live.handsOff || input.handsOff === true ? { handsOff: true } : {}),
    ...(live.readOutsideText || input.readOutsideText === true ? { readOutsideText: true } : {}),
    ...(live.audioTaint || input.audioTaint === true ? { audioTaint: true } : {}),
    ...(live.contextPulseTaint || input.contextPulseTaint === true
      ? { contextPulseTaint: true }
      : {}),
    ...(live.visualTaint || input.visualTaint === true ? { visualTaint: true } : {}),
    ...(live.mcpTaint || input.mcpTaint === true ? { mcpTaint: true } : {}),
  });
  brain.sessionTaskIds.add(taskId);
  return grant;
}

function latchOutsideText(brain: BrainTurnRuntime): void {
  brain.readOutsideText = true;
  brain.externalOutsideText = true;
  brain.nonPulseOutsideText = true;
  brain.nonPulseLanHandoffBlocked = true;
}

/** Marks the conversation for something she is told that came from outside or from the screen. */
export function latchBrainComingIn(
  brain: BrainTurnRuntime,
  from: Pick<ToldInWords, "outsideText" | "seenOnScreen">,
): void {
  if (from.outsideText) latchOutsideText(brain);
  if (from.seenOnScreen) latchBrainScreenSeen(brain, from.seenOnScreen);
}

/** Latches screen-capture visual taint unless all captured windows are allowlisted. */
export function latchBrainScreenSeen(
  brain: BrainTurnRuntime,
  windows: readonly VisualCaptureTarget[],
): void {
  const latch = {
    noteOutsideText: () => latchOutsideText(brain),
    noteVisualTaint: (target: VisualCaptureTarget) => {
      brain.visualTaint = { source: target.app ?? target.source };
    },
  };
  for (const seen of windows) {
    noteScreenSeen(latch, seen, brain.deps.desktop?.safeWindowAllowlist);
  }
}

/** Latches upward-propagated untrusted taint from a bounded sub-worker (`SA-7b`). */
export function noteBrainSubWorkerTaint(
  brain: BrainTurnRuntime,
  taint: {
    tainted?: boolean;
    readOutsideText?: boolean;
    visualTaint?: boolean;
    audioTaint?: boolean;
    vaultRagTaint?: boolean;
  },
  source?: string,
): void {
  if (
    taint.tainted ||
    taint.readOutsideText ||
    taint.visualTaint ||
    taint.audioTaint ||
    taint.vaultRagTaint
  ) {
    brain.readOutsideText = true;
    brain.externalOutsideText = true;
    brain.nonPulseOutsideText = true;
    brain.nonPulseLanHandoffBlocked = true;
    brain.savedTasks.noteEvent("helper");
  }
  if (taint.visualTaint && !brain.visualTaint) {
    brain.visualTaint = { source: source || "sub-worker" };
  }
  if (taint.audioTaint) {
    brain.audioTaint = true;
  }
}

/** Returns live context taint state for UI controls. */
export function getBrainContextTaintState(brain: BrainTurnRuntime): {
  readOutsideText: boolean;
  visualTaint: boolean;
  visualTaintSource: string | null;
  taintedExchanges: number;
  totalExchanges: number;
  lineage: TaintLineageSnapshot;
} {
  const totalExchanges = splitHistoryExchanges(brain.deps.engine.getHistory()).exchanges.length;
  const taintedExchanges =
    brain.exchangeTaints.length === totalExchanges
      ? brain.exchangeTaints.filter((t) => t.outsideText || t.visualTaint).length
      : brain.readOutsideText || brain.visualTaint !== null
        ? totalExchanges
        : 0;
  return {
    readOutsideText: brain.readOutsideText,
    visualTaint:
      brain.visualTaint !== null || brain.deps.desktop?.sight?.isVisuallyTainted?.() === true,
    visualTaintSource: brain.visualTaint?.source ?? null,
    taintedExchanges,
    totalExchanges,
    lineage: brain.getTaintLineageSnapshot(),
  };
}

/** Returns split session privacy state separating cloud egress from LAN owner handoff. */
export function getBrainSessionPrivacyState(brain: BrainTurnRuntime): {
  cloudEgressBlocked: boolean;
  lanOwnerHandoffBlocked: boolean;
  readOutsideText: boolean;
  visualTaint: boolean;
  audioTaint: boolean;
  contextPulseTaint: boolean;
  exclusionPolicyHit: boolean;
  localOnlySources: readonly string[];
} {
  const visualTaint =
    brain.visualTaint !== null || brain.deps.desktop?.sight?.isVisuallyTainted?.() === true;
  const engineCloudBlocked = brain.deps.engine.isSessionLocalOnly?.() === true;
  const engineLanBlocked =
    typeof brain.deps.engine.isLanOwnerHandoffBlocked === "function"
      ? brain.deps.engine.isLanOwnerHandoffBlocked()
      : engineCloudBlocked;
  const cloudEgressBlocked = brain.sessionReadLocalOnly || engineCloudBlocked;
  const lanOwnerHandoffBlocked =
    brain.lanOwnerHandoffBlocked ||
    engineLanBlocked ||
    brain.readOutsideText ||
    visualTaint ||
    brain.audioTaint ||
    brain.contextPulseTaint ||
    brain.exclusionPolicyHit;
  return {
    cloudEgressBlocked,
    lanOwnerHandoffBlocked,
    readOutsideText: brain.readOutsideText,
    visualTaint,
    audioTaint: brain.audioTaint,
    contextPulseTaint: brain.contextPulseTaint,
    exclusionPolicyHit: brain.exclusionPolicyHit,
    localOnlySources: [...brain.sessionLocalOnlySources],
  };
}

/** Enforces off-machine model consent for a turn, escalation, summary, or side question. */
export async function authorizeBrainOffMachine(
  brain: BrainTurnRuntime,
  view: { provider: string; scope: InferenceScope; host?: string | null; label?: string },
  call: { signal?: AbortSignal; purpose?: ModelCallPurpose } = {},
): Promise<string> {
  if (view.scope === "local-gguf" || view.scope === "local-loopback") return "on this computer";
  if (call.signal !== undefined && brain.marksKeptHere.has(call.signal)) {
    brain.keepTurnOnThisPc(call.signal);
  }
  const consentKey = offMachineConsentKey(view);
  const current = brain.turnConsent;
  const turn =
    current !== null && call.signal !== undefined && call.signal === current.signal
      ? current
      : null;
  const known = turn?.targets.get(consentKey);
  if (known) return known;
  if (brain.offMachineConsentedTargets.has(consentKey)) {
    turn?.targets.set(consentKey, "this session");
    return "this session";
  }
  if (turn && turn.messageTarget === consentKey) {
    turn.targets.set(consentKey, "this message");
    return "this message";
  }
  if (!turn || brain.turnAway || brain.deps.canPromptOffMachineConsent === false) {
    throw new OffMachineRefusedError(
      turn
        ? consentRequiredMessage(view)
        : `${consentRequiredMessage(view)} Work that runs on its own (a summary, research, a side question) is sent only once that model is allowed for the session.`,
    );
  }
  const purpose = call.purpose ?? "turn";
  const decision = await brain.askUserDecision({
    title: "Send prompt to off-machine model?",
    detail: view.label ?? `${view.provider} (${view.host ?? view.scope})`,
    note:
      purpose === "turn"
        ? "This turn will send your prompt off this computer. Saved memories remain excluded by default."
        : "This turn will send what one of her tools read (a file, a page, a search) off this computer to be summarised. Saved memories remain excluded by default.",
    sensitive: false,
    rememberable: true,
    notRememberedForChat: true,
    risk: "high-impact",
  });
  if (decision === "deny") {
    throw new OffMachineRefusedError(
      `Off-machine inference denied for ${view.provider} (${view.host ?? view.scope}).`,
    );
  }
  if (decision === "allow-session") brain.grantOffMachineConsent(consentKey);
  const basis =
    decision === "allow-session" ? "asked, allowed for the session" : "asked, allowed once";
  if (brain.turnConsent === turn) turn.targets.set(consentKey, basis);
  return basis;
}

/** Returns live `ShadowIfcTracker` plain-English taint lineage metadata (`v6.1`). */
export function getBrainTaintLineageSnapshot(brain: BrainTurnRuntime): TaintLineageSnapshot {
  const base = brain.shadowIfc.getTaintLineageSnapshot();
  const visualActive =
    brain.visualTaint !== null || brain.deps.desktop?.sight?.isVisuallyTainted?.() === true;
  const isTainted = base.tainted || brain.readOutsideText || visualActive;
  if (!isTainted || base.entries.length > 0) {
    return { ...base, tainted: isTainted };
  }
  const fallbackEntries = [
    {
      id: "ifc-latch-fallback",
      tool: visualActive ? "look_at_screen" : "signal:outside_text",
      kind: (visualActive ? "visual" : "other") as "visual" | "other",
      sourceLabel: visualActive ? (brain.visualTaint?.source ?? "screen capture") : "outside_text",
      integrity: "untrusted_external" as const,
      confidentiality: (visualActive ? "private_local" : "public") as "private_local" | "public",
      turnIndex: base.currentTurn,
      turnsAgo: 0,
      recordedAtMs: Date.now(),
    },
  ];
  const formatted = formatPlainEnglishTaintLineage(fallbackEntries);
  return {
    ...base,
    tainted: true,
    entries: fallbackEntries,
    summary: formatted.summary,
    chipLabel: visualActive ? "Using screen info" : formatted.chipLabel,
  };
}

/** Issues a 1-click bounded single-target declassification (2m / 1 use) keeping session taint intact. */
export function issueBrainSingleTargetDeclassification(
  brain: BrainTurnRuntime,
  input: {
    permissionId?: string;
    toolName: string;
    target: string;
    ttlMs?: number;
  },
): {
  ok: boolean;
  grantId?: string;
  toolName?: string;
  normalizedTarget?: string;
  expiresAt?: number;
  maxInvocations?: 1;
  remainingInvocations?: 0 | 1;
  answeredPendingPermission?: boolean;
  sessionTaintIntact: true;
  error?: string;
} {
  if (!brain.capabilityGrants) {
    return {
      ok: false,
      sessionTaintIntact: true,
      error: "CapabilityGrantStore is unavailable in this session.",
    };
  }
  try {
    const grant = brain.capabilityGrants.issueSingleTargetDeclassification({
      taskId: brain.activeTaskId,
      principal: brain.principal,
      toolName: input.toolName,
      target: input.target,
      captainConfirmed: true,
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      callerOrigin: "pc-local",
      away: brain.turnAway,
      handsOff: brain.deps.config.value.handsOff === true,
      home: brain.deps.environment.home,
      workspace: brain.deps.environment.workspace,
      ...(brain.deps.privateDirs ? { privateDirs: brain.deps.privateDirs } : {}),
    });
    let answeredPendingPermission = false;
    if (input.permissionId && brain.pendingPermissions.has(input.permissionId)) {
      brain.answerPermission(input.permissionId, "allow");
      // Answering the pending prompt IS the single permitted use: exhaust the grant immediately
      // so a second action on the same target must ask again instead of getting two approvals.
      brain.capabilityGrants.consume(grant.grantId);
      answeredPendingPermission = true;
    }
    return {
      ok: true,
      grantId: grant.grantId,
      toolName: grant.tools[0] ?? input.toolName,
      ...(grant.exactTarget ? { normalizedTarget: grant.exactTarget } : {}),
      expiresAt: grant.expiresAt,
      maxInvocations: 1,
      remainingInvocations: answeredPendingPermission ? 0 : 1,
      answeredPendingPermission,
      sessionTaintIntact: true,
    };
  } catch (error) {
    return {
      ok: false,
      sessionTaintIntact: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
