import { createHash } from "node:crypto";
import { homedir } from "node:os";
import type { QuestionFacts } from "../../shared/questionFacts.ts";
import { replaceInternalCaptain } from "../characterLayer.ts";
import { disclosedKindsForTool } from "../costAudit.ts";
import {
  assessDryRunCommandSafety,
  computeDryRunWritePreview,
  enrichActionPreviewWithCounterfactual,
} from "../dryRun.ts";
import { OWN_CODE_ROOT } from "../ownCodeRoot.ts";
import {
  ApprovalBudgetExceededError,
  buildActionPreview,
  changesSomething,
  ExclusionBlockedError,
  hasShellExpansion,
  LOCAL_ONLY_RESULT_TOOLS,
  noteToolSequence,
  resolveToolPath,
  TOOLS,
  toolVerdict,
  worksHisDesktop,
  type ActionPreview,
  type PolicyContext,
  type RequestSummary,
  type Verdict,
} from "../permissions.ts";
import {
  type QuarantinedExtractResult,
  readingFailed,
} from "../quarantinedReader.ts";
import { savesElsewhere } from "../runtimeTruth/fileStates.ts";
import { requestFacts, toolQuestionFacts } from "../questionFacts.ts";
import { describeRequest } from "../requestWords.ts";
import {
  classifyApprovalRisk,
  DEFAULT_SAFE_WINDOW_ALLOWLIST,
  isWindowAllowlisted,
  sanitizeVisualText,
  SENSITIVE_REASON,
  type VisualCaptureTarget,
} from "../riskRules.ts";
import { verifyShellCommandPreExec } from "../runtimeTruth.ts";
import { withoutSecrets } from "../secrets.ts";
import { classifyError, ownCodeFrameLabel, ownCodeFrames } from "../selfRepair/signature.ts";
import { TOOL_STEP_LIMIT_REFUSAL } from "../sharedToolLoop.ts";
import {
  classifyToolActionTier,
  commandTargetsImmutableFormalSpec,
  IMMUTABLE_SPEC_BLOCK_REASON,
  isImmutableFormalSpecPath,
} from "../tapProofTickets.ts";
import type { CallGate, CallOutcome } from "../trace.ts";
import { BUDGET_DECLINE_RESULT } from "../turnBudget.ts";
import type { TapProofTicketGate, VHarnessTurnHandle } from "../vharnessKernel.ts";
import {
  callSnapshotStore,
  DECLINED,
  DECLINED_ALREADY,
  DECLINED_ANOTHER_WAY,
  ENOUGH_SEARCHING,
  FAILED_RESULT,
  HANDS_OFF,
  ledgerOf,
  MANY_WAYS,
  MAX_DECLINES_PER_REPLY,
  MAX_STEPS_PER_REPLY,
  MOUSE_TAKEN,
  OWN_CODE_MESSAGE_CHARS,
  ownSequenceGuardOf,
  SAME_CALL_AGAIN,
  SPOKE_OVER_DECLINED,
  SPOKE_OVER_GATE_REASON,
  STAYS_ON_THIS_COMPUTER,
  TOO_MANY_NOES,
} from "./constants.ts";
import type { ToolHost } from "./types.ts";

const WHOLE_SYSTEM = "It reaches beyond your files, to the whole system.";

/** The plain facts beside a question. They only inform: failing to work them out stops nothing. */
async function factsOf(
  host: ToolHost,
  toolName: string,
  input: unknown,
  summary: RequestSummary,
  verdict: Extract<Verdict, { decision: "ask" }>,
  preview: ActionPreview,
  serviceHints: readonly string[],
): Promise<QuestionFacts> {
  const { note, noteIsHers } = summary;
  const question = {
    title: summary.title,
    detail: String(summary.detail),
    diff: summary.diff ?? null,
    sensitive: verdict.sensitive,
    ruleSays: verdict.reason,
    toolName,
    reasons: [
      preview.irreversible && preview.blastRadius === "system_wide" ? WHOLE_SYSTEM : null,
      ...serviceHints,
      // The new text of a file stands whole on the card, so only its size is said here.
      noteIsHers ? null : toolName === TOOLS.writeFile ? note?.replace(/ It starts:\n[^]*$/, "") : note,
      // The card says it by itself of everything private.
      verdict.reason.replace(SENSITIVE_REASON, ""),
    ],
  };
  const policy = host.policy();
  const thinksHere = host.thinksHere?.();
  return toolQuestionFacts(
    { ...question, input, preview, herWords: noteIsHers ? note : null },
    {
      policy: host.exclusionPolicy ? { ...policy, exclusionPolicy: host.exclusionPolicy } : policy,
      ...(host.snapshotBeforeChange
        ? {
            copiesKept: async (bytes: number) => {
              await host.snapshotsAvailable?.(bytes);
              return true;
            },
          }
        : {}),
      ...(thinksHere === undefined ? {} : { thinksHere }),
      boxed: host.microSandbox === true,
    },
  ).catch(() => requestFacts({ ...question, note, actionPreview: preview }));
}

/**
 * She has taken a picture of the screen, or of a window on it, and what it showed may
 * reach her or decide what a tool does. Unless the window is on the safe-window allowlist
 * (empty by default; a whole-screen picture is never on it), the picture may carry
 * instructions: the conversation now holds outside text and is visually tainted, so
 * outbound tools ask first. Returns true when it latched.
 */
export function noteScreenSeenImpl(
  host: Pick<ToolHost, "noteOutsideText" | "noteVisualTaint">,
  seen: VisualCaptureTarget,
  allowlist: readonly string[] = DEFAULT_SAFE_WINDOW_ALLOWLIST,
): boolean {
  if (isWindowAllowlisted(seen, allowlist)) return false;
  host.noteOutsideText();
  host.noteVisualTaint?.(seen);
  return true;
}

/**
 * Wraps a tool so every call goes through the same gate: the step limit, the permission
 * rules, the user's answer, and error handling. A tool never runs unless this lets it.
 */
export function guardedImpl<Input>(
  host: ToolHost,
  toolName: string,
  activity: (input: Input) => string,
  run: (input: Input) => Promise<string>,
): (input: Input) => Promise<string> {
  const gated = gate(host, toolName, activity, run);
  return async (input) => {
    // How the call ended is what the gate itself wrote down for it.
    const began = Date.now();
    const ending: { outcome: CallOutcome; asked: boolean; gate?: CallGate; gateReason?: string } = {
      outcome: "failed",
      asked: false,
    };
    const result = await gated(input, ending);
    try {
      host.traced?.({
        tool: toolName,
        // Whole: whoever keeps it takes out secrets first and cuts it short after.
        input: JSON.stringify(input) ?? "",
        result,
        outcome: ending.outcome,
        asked: ending.asked,
        ms: Date.now() - began,
        ...(ending.gate ? { gate: ending.gate } : {}),
        ...(ending.gateReason ? { gateReason: ending.gateReason } : {}),
      });
    } catch {
      // Keeping a record must never be what breaks a call.
    }
    return result;
  };
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isDryRunSafeLocalReadOnly(toolName: string, input: unknown): boolean {
  const action =
    typeof input === "object" && input !== null && typeof (input as Record<string, unknown>)["action"] === "string"
      ? ((input as Record<string, unknown>)["action"] as string)
      : "";
  switch (toolName) {
    case TOOLS.readFile:
    case TOOLS.findFiles:
    case TOOLS.findApps:
    case TOOLS.shipStatus:
    case TOOLS.calculate:
    case TOOLS.recall:
    case TOOLS.searchConnectors:
    case TOOLS.selfCheck:
      return true;
    case TOOLS.activateSkill:
      return action === "list";
    case TOOLS.windows:
      return action === "list";
    case TOOLS.sound:
      return action === "now_playing" || action === "get_volume";
    default:
      return false;
  }
}

/** What he asked in this turn, for the reader of what a tool brought. */
export function askedNow(host: ToolHost): { readonly question?: string } {
  const question = host.currentOwnerMessage?.()?.trim();
  return question ? { question } : {};
}

export function formatQuarantinedFailure(
  source: string,
  ref: string,
  q: QuarantinedExtractResult<unknown>,
  rawLabel: string,
): string {
  // T-4a: When the resilient QuarantinedReader produced a strict non-prose structural fallback
  // (zero free-form prose/instructions), return that structured metadata while keeping raw
  // untrusted prose withheld and outside-text taint latched.
  if (q.structuralFallback) {
    return q.summary;
  }
  const safeErr = sanitizeVisualText(q.provenance.error ?? "rejected", 200) || "rejected";
  return `[QUARANTINED_DATA source=${source} ref=${sanitizeVisualText(ref, 160)}] ${readingFailed(safeErr)} Its ${rawLabel} is withheld.`;
}

async function quarantineGateResult(
  host: ToolHost,
  policySnapshot: PolicyContext,
  toolName: string,
  rawResult: string,
): Promise<string> {
  const reader = host.quarantinedReader;
  if (!reader) return rawResult;

  if (toolName.startsWith("mcp:")) {
    const failedPrefix = rawResult.startsWith("That failed: ") ? "That failed: " : "";
    const q = await reader.summarizeUntrusted({
      source: "mcp",
      sourceRef: toolName,
      content: rawResult,
      ...askedNow(host),
      classification: "workspace",
      taskId: policySnapshot.taskId,
      signal: host.signal(),
    });
    if (q.ok) {
      return `${failedPrefix}${q.summary}`;
    }
    return `${failedPrefix}${formatQuarantinedFailure("mcp", toolName, q, "MCP output")}`;
  }

  if (toolName === TOOLS.notifications) {
    if (FAILED_RESULT.test(rawResult)) {
      const q = await reader.summarizeUntrusted({
        source: "notice",
        sourceRef: "desktop_notifications",
        content: rawResult,
        classification: "private",
        taskId: policySnapshot.taskId,
        signal: host.signal(),
      });
      if (q.ok) {
        return `That failed: ${q.summary}`;
      }
      return `That failed: ${formatQuarantinedFailure("notice", "desktop_notifications", q, "notifications error")}`;
    }
    if (!rawResult.startsWith("Notifications, newest first")) {
      return rawResult;
    }
    host.recordAuditEvent?.({
      taskId: policySnapshot.taskId ?? "default",
      kind: "content_seen",
      sourceKind: "notice",
      seenContentHash: sha256Text(rawResult),
      seenSummary: "notifications:desktop",
      disclosedDataKinds: ["notifications"],
      disclosedTargets: [],
      dryRun: false,
    });
    const q = await reader.summarizeUntrusted({
      source: "notice",
      sourceRef: "desktop_notifications",
      content: rawResult,
      classification: "private",
      taskId: policySnapshot.taskId,
      signal: host.signal(),
    });
    if (q.ok) {
      return q.summary;
    }
    return formatQuarantinedFailure("notice", "desktop_notifications", q, "notifications");
  }

  if (toolName.startsWith("plugin:")) {
    const failedPrefix = FAILED_RESULT.test(rawResult) ? "That failed: " : "";
    const q = await reader.summarizeUntrusted({
      source: "other",
      sourceRef: toolName,
      content: rawResult,
      ...askedNow(host),
      classification: "workspace",
      taskId: policySnapshot.taskId,
      signal: host.signal(),
    });
    if (q.ok) {
      return `${failedPrefix}${q.summary}`;
    }
    return `${failedPrefix}${formatQuarantinedFailure("other", toolName, q, "plugin output")}`;
  }

  if ((toolName === TOOLS.webSearch || toolName === TOOLS.readWebPage) && FAILED_RESULT.test(rawResult)) {
    const q = await reader.summarizeUntrusted({
      source: "web",
      sourceRef: toolName,
      content: rawResult,
      ...askedNow(host),
      classification: "workspace",
      taskId: policySnapshot.taskId,
      signal: host.signal(),
    });
    if (q.ok) {
      return `That failed: ${q.summary}`;
    }
    return `That failed: ${formatQuarantinedFailure("web", toolName, q, "web error")}`;
  }

  return rawResult;
}


function hintOwnCodeFault(host: ToolHost, toolName: string, error: unknown): void {
  if (!host.repairHint) return;
  try {
    const found = ownCodeFrames(error, OWN_CODE_ROOT);
    if (found === null) return;
    const message = error instanceof Error ? withoutSecrets(error.message) : "";
    host.repairHint({
      kind: "own-code",
      tool: toolName,
      codeSuspect: {
        errorClass: classifyError(error),
        topFrame: ownCodeFrameLabel(found.top, OWN_CODE_ROOT),
        errorName: found.errorName,
        frames: { top: found.top, callers: found.callers },
        ...(message ? { message: message.slice(0, OWN_CODE_MESSAGE_CHARS) } : {}),
      },
    });
  } catch {
    // A hint must never be what breaks a call.
  }
}

export function gate<Input>(
  host: ToolHost,
  toolName: string,
  activity: (input: Input) => string,
  run: (input: Input) => Promise<string>,
): (
  input: Input,
  ending: { outcome: CallOutcome; asked: boolean; gate?: CallGate; gateReason?: string },
) => Promise<string> {
  return async (input, ending) => {
    let approved = false;
    let started = false;
    const callMeta: { snapshotId?: string } = {};
    // Read before the tool runs: a search's own results must not count against the search.
    const hostPolicy = host.policy();
    // Every call is put to a sequence guard and, once it goes ahead, written down in it:
    // the one the host's rules carry, or one kept for this host when they carry none.
    const sharedSequenceGuard = hostPolicy.sequenceGuard !== undefined;
    const basePolicy: PolicyContext = sharedSequenceGuard
      ? hostPolicy
      : { ...hostPolicy, sequenceGuard: ownSequenceGuardOf(host) };
    const policySnapshot: PolicyContext =
      host.exclusionPolicy && !basePolicy.exclusionPolicy
        ? { ...basePolicy, exclusionPolicy: host.exclusionPolicy }
        : basePolicy;
    const tainted = policySnapshot.readOutsideText === true;
    const isDryRun = host.dryRun === true;
    const finished = (ok: boolean): void =>
      host.finished?.({
        tool: toolName,
        detail: String(describeRequest(toolName, input).detail),
        ok,
        approved,
        tainted,
        started,
      });
    const audit = (
      outcome: "done" | "failed" | "declined" | "refused",
      gate?: CallGate,
      gateReason?: string,
    ): void => {
      ending.outcome = outcome;
      ending.asked = approved || (outcome === "declined" && !host.nobodyToAsk);
      if (gate) ending.gate = gate;
      if (gateReason) ending.gateReason = gateReason;
      host.audit?.({
        tool: toolName,
        detail: String(describeRequest(toolName, input).detail),
        outcome,
        asked: approved || (outcome === "declined" && !host.nobodyToAsk),
        ...(callMeta.snapshotId ? { snapshotId: callMeta.snapshotId } : {}),
        ...(isDryRun ? { dryRun: true } : {}),
      });
    };
    const userAddr = host.userAddress?.();
    const adapt = (msg: string): string => replaceInternalCaptain(msg, userAddr);
    /** Set once the call is known to be going ahead; see the ledger's `lastCall`. */
    let noteAnswer: (answer: string) => void = () => undefined;
    // Saving a note is how she keeps what she learned when time is up: it is never
    // declined, and it does not start the clock.
    if (toolName !== TOOLS.remember) {
      const verdict = host.turnBudget?.()?.noteCallStarting(toolName);
      if (verdict === "decline" || verdict === "stop") {
        audit("refused", "refused", "turn time budget reached");
        return BUDGET_DECLINE_RESULT;
      }
    }
    const maxSteps = host.maxSteps?.() ?? MAX_STEPS_PER_REPLY;
    if (host.step() > maxSteps) {
      audit("refused", "refused", "reply step limit reached");
      return TOOL_STEP_LIMIT_REFUSAL;
    }
    // Withheld exactly as `<memories>` and her notes are: what these return is read only
    // by the local model.
    if (LOCAL_ONLY_RESULT_TOOLS.has(toolName) && host.isOffMachineRoute?.()) {
      audit("refused", "refused", "local-only data on an off-machine route");
      return adapt(STAYS_ON_THIS_COMPUTER);
    }
    try {
      // Before anything else: with her hands off the controls nothing that changes
      // anything runs (nor do direct desktop/IDE/browser/lecture hands), and the user is not even asked.
      if (
        policySnapshot.handsOff &&
        (changesSomething(toolName, input) ||
          toolName === TOOLS.ideContext ||
          toolName === TOOLS.browserTab ||
          toolName === TOOLS.summarizeLecture ||
          (toolName === TOOLS.activateSkill &&
            (typeof input !== "object" ||
              input === null ||
              (input as Record<string, unknown>)["action"] !== "list")))
      ) {
        audit("refused", "refused", "hands off the controls");
        return adapt(HANDS_OFF);
      }
      // His mouse and keyboard while he has taken them back: refused, and he is not asked.
      if (policySnapshot.pointerTakenOver === true && worksHisDesktop(toolName, input)) {
        audit("refused", "refused", "he has taken his mouse and keyboard back");
        return adapt(MOUSE_TAKEN);
      }
      const ledger = ledgerOf(host);
      const looksOnly = !changesSomething(toolName, input);
      const thisCall = `${toolName}\u0000${JSON.stringify(input)}`;
      if (looksOnly && ledger.lastCall === thisCall && ledger.timesRunning >= 2) {
        audit("refused", "refused", "repeated identical lookup");
        return adapt(SAME_CALL_AGAIN);
      }
      if (toolName === TOOLS.webSearch && host.searchesPerReply !== undefined) {
        ledger.searches += 1;
        if (ledger.searches > host.searchesPerReply) {
          audit("refused", "refused", "search limit reached");
          return ENOUGH_SEARCHING;
        }
      }
      const resolveVHarnessGate = (): TapProofTicketGate | null =>
        typeof host.vharnessGate === "function" ? host.vharnessGate() : (host.vharnessGate ?? null);
      const extractTapTargetPath = (): string => {
        if (typeof input === "object" && input !== null) {
          const rec = input as Record<string, unknown>;
          for (const key of ["path", "target", "url", "command", "to", "file"]) {
            const v = rec[key];
            if (typeof v === "string" && v.trim()) return v.trim().slice(0, 512);
          }
        }
        return policySnapshot.workspace;
      };
      // Immutable-Spec Rule (Roadmap v9.0 Track 1 / arXiv:2509.22908): LLM tools are HARD-BLOCKED
      // from mutating formal/lean/ safety specifications (including via file/dir/dangling symlinks)
      // before prompt or execution.
      if (toolName === TOOLS.writeFile) {
        const rawWritePath =
          typeof input === "object" && input !== null && typeof (input as Record<string, unknown>)["path"] === "string"
            ? ((input as Record<string, unknown>)["path"] as string)
            : "";
        if (rawWritePath) {
          const resolvedWritePath = await resolveToolPath(rawWritePath, policySnapshot).catch(() => rawWritePath);
          if (
            isImmutableFormalSpecPath(rawWritePath, policySnapshot.workspace) ||
            isImmutableFormalSpecPath(resolvedWritePath, policySnapshot.workspace)
          ) {
            await resolveVHarnessGate()?.recordImmutableSpecAttempt({
              source: "brain_tool",
              toolName,
              targetPath: rawWritePath,
            });
            audit("refused", "refused", IMMUTABLE_SPEC_BLOCK_REASON);
            return `That failed: ${IMMUTABLE_SPEC_BLOCK_REASON}`;
          }
          // Before he is asked: a yes would put the file where he did not want it.
          const elsewhere = savesElsewhere(rawWritePath, resolvedWritePath, policySnapshot.home, host.currentOwnerMessage?.() ?? "", policySnapshot.folders);
          if (elsewhere !== undefined) {
            audit("failed", "refused", "a bare name, though he named a place");
            return adapt(elsewhere);
          }
        }
      }
      if (
        (toolName === TOOLS.runCommand || toolName === TOOLS.startMission) &&
        typeof input === "object" &&
        input !== null &&
        typeof (input as Record<string, unknown>)["command"] === "string" &&
        commandTargetsImmutableFormalSpec(
          (input as Record<string, unknown>)["command"] as string,
          policySnapshot.workspace,
        )
      ) {
        const cmdText = (input as Record<string, unknown>)["command"] as string;
        await resolveVHarnessGate()?.recordImmutableSpecAttempt({
          source: "brain_tool",
          toolName,
          targetPath: cmdText.slice(0, 256),
        });
        audit("refused", "refused", IMMUTABLE_SPEC_BLOCK_REASON);
        return `That failed: ${IMMUTABLE_SPEC_BLOCK_REASON}`;
      }
      const carePreExec =
        toolName === TOOLS.runCommand &&
        typeof input === "object" &&
        input !== null &&
        typeof (input as Record<string, unknown>)["command"] === "string"
          ? verifyShellCommandPreExec((input as Record<string, unknown>)["command"] as string)
          : null;
      if (carePreExec && carePreExec.verdict === "block" && !isDryRun) {
        audit(
          "refused",
          "refused",
          `CARE pre-exec blocked (${carePreExec.riskFlags.join(", ")})`,
        );
        return `That failed: blocked by CARE pre-execution safety verifier (${carePreExec.riskFlags.join(", ")}) before shell execution.`;
      }
      const verdict = await toolVerdict(toolName, input, policySnapshot);
      if (verdict.decision === "ask") {
        const summary = verdict.summary ?? describeRequest(toolName, input, policySnapshot.workspace);
        // A no stands for the rest of the reply: the same question is not put twice, and
        // after a few noes no further question is put at all. Asking until the answer
        // changes is how a tired user ends up allowing something.
        // Everything the user was shown: the same file with other contents is another question.
        const asking = `${summary.title}\u0000${String(summary.detail)}\u0000${summary.note ?? ""}\u0000${summary.diff ?? ""}`;
        const isRepeat = policySnapshot.alreadyRan !== undefined;
        const declined = isRepeat ? ledger.declinedRepeats : ledger.declined;
        if (!host.nobodyToAsk && declined.has(asking)) {
          audit("refused", "ask-declined", "already declined in this reply");
          return adapt(DECLINED_ALREADY);
        }
        // What was just refused, tried another way: not put to the user.
        if (!host.nobodyToAsk && ledger.declinedAWay && MANY_WAYS.has(toolName)) {
          audit("refused", "ask-declined", "similar action declined in this reply");
          return adapt(DECLINED_ANOTHER_WAY);
        }
        if (!host.nobodyToAsk && declined.size >= MAX_DECLINES_PER_REPLY) {
          audit("refused", "refused", "too many declined prompts in this reply");
          return adapt(TOO_MANY_NOES);
        }
        const risk = classifyApprovalRisk({
          toolName,
          changesSomething: !looksOnly,
          sensitive: verdict.sensitive,
          ...(verdict.commandRisk ? { commandRisk: verdict.commandRisk } : {}),
          title: summary.title,
          detail: summary.detail,
        });
        const rawCommand =
          toolName === TOOLS.runCommand || toolName === TOOLS.startMission
            ? String(summary.detail)
            : (summary.rawCommand ?? null);
        const baseActionPreview =
          verdict.actionPreview ??
          summary.actionPreview ??
          buildActionPreview(toolName, input, verdict, policySnapshot);
        const actionPreview = await enrichActionPreviewWithCounterfactual(
          toolName,
          input,
          baseActionPreview,
          policySnapshot,
        ).catch(() => baseActionPreview);
        const previewNote = actionPreview.irreversible
          ? `[IRREVERSIBLE: ${actionPreview.actionType}, blastRadius=${actionPreview.blastRadius}] ${actionPreview.summary}`
          : null;
        const serviceHints = carePreExec?.affectedServiceHints ?? [];
        const careHintsNote =
          serviceHints.length > 0 ? `[CARE SERVICE WARNING] ${serviceHints.join(" ")}` : null;
        const question = {
          ...summary,
          note:
            [previewNote, careHintsNote, summary.note, verdict.reason]
              .filter(Boolean)
              .join("\n") || null,
          sensitive: verdict.sensitive,
          risk,
          toolName,
          actionPreview,
          ...(summary.diff
            ? { diff: summary.diff }
            : actionPreview.impactCard?.counterfactualDiff
              ? { diff: actionPreview.impactCard.counterfactualDiff }
              : {}),
          ...(rawCommand ? { rawCommand } : {}),
          // Only an exact, fully spelled-out command is safe to wave through again. A
          // saved file can differ in content next time, and a wildcard can match other files.
          rememberable:
            verdict.rememberable ??
            ((toolName === TOOLS.runCommand && !hasShellExpansion(String(summary.detail))) ||
              // Looking and reading the clipboard are the same question every time.
              toolName === TOOLS.lookAtScreen ||
              (toolName === TOOLS.clipboard && summary.title.startsWith("Let her read"))),
          // With nobody to ask, the question is never seen.
          ...(host.nobodyToAsk
            ? {}
            : {
                facts: await factsOf(
                  host,
                  toolName,
                  input,
                  summary,
                  verdict,
                  actionPreview,
                  serviceHints,
                ),
              }),
        };
        const allowed = await host.ask(question);
        if (!allowed && !host.nobodyToAsk && host.wasSpokenOver?.(question)) {
          // Not a no: it is not remembered as declined, so the same call may be asked again.
          audit("declined", "ask-declined", SPOKE_OVER_GATE_REASON);
          return adapt(SPOKE_OVER_DECLINED);
        }
        if (!allowed) {
          if (!host.nobodyToAsk) {
            declined.add(asking);
            if (!isRepeat && MANY_WAYS.has(toolName)) ledger.declinedAWay = true;
          }
          // With nobody there to ask, it was refused, not declined by anyone.
          audit(
            host.nobodyToAsk ? "refused" : "declined",
            host.nobodyToAsk ? "refused" : "ask-declined",
            host.nobodyToAsk ? "nobody at the PC to approve" : verdict.reason,
          );
          return host.nobodyToAsk ? adapt(host.nobodyToAskReply ?? DECLINED) : adapt(DECLINED);
        }
        // He may have taken his mouse back while the question was up: his yes came before that.
        if (host.policy().pointerTakenOver === true && worksHisDesktop(toolName, input)) {
          audit("refused", "refused", "he took his mouse and keyboard back while being asked");
          return adapt(MOUSE_TAKEN);
        }
        approved = true;
      }

      // Global dry-run mode (F6.5): intercept ALL mutating, network, and external calls before `run(input)`.
      if (isDryRun && !isDryRunSafeLocalReadOnly(toolName, input)) {
        let dryResult: string;
        if (toolName === TOOLS.writeFile) {
          const rec = (typeof input === "object" && input !== null ? input : {}) as Record<
            string,
            unknown
          >;
          const targetPath = await resolveToolPath(
            typeof rec["path"] === "string" ? rec["path"] : "",
            policySnapshot,
          );
          const content = typeof rec["content"] === "string" ? rec["content"] : "";
          const preview = host.dryRunner
            ? await host.dryRunner.dryRunWriteFilePreview(targetPath, content)
            : await computeDryRunWritePreview(targetPath, content);
          dryResult = preview.summary;
        } else if (toolName === TOOLS.runCommand) {
          const rec = (typeof input === "object" && input !== null ? input : {}) as Record<
            string,
            unknown
          >;
          const cmd = typeof rec["command"] === "string" ? rec["command"] : "";
          const safety = await assessDryRunCommandSafety(
            cmd,
            policySnapshot.workspace,
            policySnapshot.home ?? homedir(),
            { privateDirs: policySnapshot.privateDirs },
          );
          if (!safety.safe || !host.dryRunner) {
            dryResult = `[DRY-RUN] Dry-run simulated command "${cmd}" in ${policySnapshot.workspace} (${safety.reason ?? "non-executing simulation"}) — zero host/network/external side effects.`;
          } else {
            try {
              const sim = await host.dryRunner.dryRunSingleCommand(
                cmd,
                policySnapshot.workspace,
                "Simulated command",
                { isolatedOnly: true },
              );
              dryResult = sim.summary;
            } catch {
              dryResult = `[DRY-RUN] Dry-run simulated command "${cmd}" in ${policySnapshot.workspace} — zero host/network/external side effects.`;
            }
          }
        } else {
          const detail = String(describeRequest(toolName, input).detail);
          dryResult = `[DRY-RUN] Simulated ${toolName}${detail ? ` (${detail})` : ""} — zero host/network/external side effects.`;
        }
        started = true;
        finished(true);
        audit(
          "done",
          verdict.decision === "ask" ? "ask-allowed" : "allow",
          "dry-run simulation",
        );
        host.recordAuditEvent?.({
          taskId: policySnapshot.taskId ?? "default",
          kind: "dry_run",
          sourceKind: toolName,
          seenSummary: dryResult.slice(0, 300),
          disclosedDataKinds: disclosedKindsForTool(toolName),
          disclosedTargets: [toolName],
          dryRun: true,
        });
        return dryResult;
      }

      const matchedGrantId = verdict.decision === "allow" ? verdict.matchedGrantId : undefined;
      if (matchedGrantId && host.consumeGrant) {
        if (!host.consumeGrant(matchedGrantId)) {
          audit("refused", "refused", "capability grant expired or exhausted");
          return "That failed: capability grant expired or was exhausted.";
        }
      }

      // Roadmap v9.0 Track 1: Verus-verified vHarness cancel-barrier, causal callback ordering,
      // and Lean 4 TAP proof-carrying action ticket enforcement for every Tier-3 irreversible call.
      const vharnessGate = resolveVHarnessGate();
      let vharnessTurnHandle: VHarnessTurnHandle | null = null;
      if (vharnessGate) {
        if (host.signal?.()?.aborted) {
          await vharnessGate.cancelTurn("tool_pre_exec_aborted").catch(() => undefined);
          audit("refused", "refused", "cancelled before tool execution");
          return "That failed: cancelled by vHarness interrupt barrier before execution (0 post-cancellation side effects).";
        }
        vharnessTurnHandle = (await host.vharnessTurn?.().catch(() => null)) ?? null;
        if (vharnessTurnHandle) {
          if (host.signal?.()?.aborted || vharnessGate.isTurnCancelled(vharnessTurnHandle.epoch)) {
            await vharnessGate.checkToolCallback({
              epoch: vharnessTurnHandle.epoch,
              turnId: vharnessTurnHandle.turnId,
              callbackSeq: vharnessTurnHandle.nextCallbackSeq(),
              toolName,
            }).catch(() => undefined);
            audit("refused", "refused", "cancelled by vHarness causal barrier");
            return "That failed: cancelled by vHarness interrupt barrier before execution (0 post-cancellation side effects).";
          }
          const cbOrder = await vharnessGate.checkToolCallback({
            epoch: vharnessTurnHandle.epoch,
            turnId: vharnessTurnHandle.turnId,
            callbackSeq: vharnessTurnHandle.nextCallbackSeq(),
            toolName,
          });
          if (!cbOrder.allowed) {
            audit("refused", "refused", `vHarness causal barrier rejected (${cbOrder.code})`);
            return `That failed: tool execution blocked by vHarness causal barrier (${cbOrder.code}).`;
          }
        }
        const tier = classifyToolActionTier(
          toolName,
          input,
          verdict.decision === "ask" ? verdict.actionPreview : undefined,
        );
        if (tier === 3) {
          const tapDecision = await vharnessGate.authorizeTier3Action({
            source: "brain_tool",
            ...(vharnessTurnHandle
              ? { epoch: vharnessTurnHandle.epoch, turnId: vharnessTurnHandle.turnId }
              : {}),
            toolName,
            targetPath: extractTapTargetPath(),
            baseDir: policySnapshot.workspace,
            actionInput: input,
            tier: 3,
            ownerApproved: approved,
            ctrace: {
              consent: approved ? "granted" : "missing",
              purpose: "owner_direct_task",
              erasure: "none",
              tainted:
                tainted ||
                policySnapshot.visualTaint === true ||
                policySnapshot.audioTaint === true ||
                policySnapshot.mcpTaint === true,
            },
          });
          if (!tapDecision.allowed) {
            audit("refused", "refused", `TAP proof ticket denied (${tapDecision.code}): ${tapDecision.reason}`);
            return `That failed: Tier-3 action denied by Verus vHarness TAP kernel (${tapDecision.code}): ${tapDecision.reason}`;
          }
        }
      }

      // Written down as it goes ahead (a call that was refused, declined or only simulated
      // read and sent nothing). An MCP tool's call is written down by the hub that makes
      // it, which knows what the server declares about the tool, when the host's rules
      // carry the hub's (`mcpPolicy`) and so hand it this same guard; otherwise here, going
      // by its name.
      const hubWritesItDown =
        toolName.startsWith("mcp:") && sharedSequenceGuard && hostPolicy.mcpPolicy !== undefined;
      const written = hubWritesItDown
        ? undefined
        : noteToolSequence(toolName, input, policySnapshot);
      started = true;
      host.ran(toolName);
      host.activity(activity(input));
      noteAnswer = (answer): void => {
        if (looksOnly && ledger.lastCall === thisCall && ledger.lastAnswer === answer) {
          ledger.timesRunning += 1;
        } else {
          ledger.timesRunning = 1;
        }
        // A call that changes something breaks the run: after it the same look may differ.
        ledger.lastCall = looksOnly ? thisCall : "";
        ledger.lastAnswer = answer;
      };
      let rawResult: string;
      try {
        rawResult = await callSnapshotStore.run(callMeta, () => run(input));
      } finally {
        // What it read is in her hands from now, however long it ran.
        if (written) policySnapshot.sequenceGuard?.refresh(written);
      }
      const result = await quarantineGateResult(host, policySnapshot, toolName, rawResult);
      noteAnswer(result);
      const ok = !FAILED_RESULT.test(result);
      finished(ok);
      audit(
        ok ? "done" : "failed",
        verdict.decision === "ask" ? "ask-allowed" : "allow",
        verdict.decision === "ask" ? verdict.reason : "allowed by standing policy",
      );
      if (
        ok &&
        (toolName.startsWith("mcp:") ||
          toolName === TOOLS.webSearch ||
          toolName === TOOLS.readWebPage ||
          toolName === TOOLS.research ||
          toolName === TOOLS.remote ||
          toolName === TOOLS.phone)
      ) {
        host.recordAuditEvent?.({
          taskId: policySnapshot.taskId ?? "default",
          kind: "tool_disclosure",
          sourceKind: toolName,
          seenContentHash: sha256Text(result),
          seenSummary: `${toolName}: ${String(describeRequest(toolName, input).detail)}`,
          disclosedDataKinds: disclosedKindsForTool(toolName),
          disclosedTargets: [toolName],
          dryRun: false,
          ...(callMeta.snapshotId ? { snapshotId: callMeta.snapshotId } : {}),
          ...(matchedGrantId ? { grantId: matchedGrantId } : {}),
        });
      }
      return result;
    } catch (error) {
      finished(false);
      if (error instanceof ExclusionBlockedError) {
        audit("refused", "refused", error.message);
        return error.message;
      }
      if (error instanceof ApprovalBudgetExceededError) {
        audit("refused", "refused", error.message);
        host.onApprovalBudgetPaused?.(error.snapshot);
        return `That failed: ${error.message}`;
      }
      hintOwnCodeFault(host, toolName, error);
      const rawReason = error instanceof Error ? error.message : String(error);
      const isUntrustedExternal =
        toolName.startsWith("mcp:") ||
        toolName.startsWith("plugin:") ||
        toolName === TOOLS.webSearch ||
        toolName === TOOLS.readWebPage ||
        toolName === TOOLS.notifications;
      const reason = isUntrustedExternal ? sanitizeVisualText(rawReason, 1000) : rawReason;
      audit("failed", started ? (approved ? "ask-allowed" : "allow") : "refused", reason);
      let failure = `That failed: ${reason}`;
      if (isUntrustedExternal && host.quarantinedReader) {
        try {
          failure = await quarantineGateResult(
            host,
            policySnapshot,
            toolName,
            `That failed: ${rawReason}`,
          );
          if (!failure.startsWith("That failed: ")) {
            failure = `That failed: ${failure}`;
          }
        } catch {
          const source = toolName.startsWith("mcp:")
            ? "mcp"
            : toolName === TOOLS.notifications
              ? "notice"
              : toolName === TOOLS.webSearch || toolName === TOOLS.readWebPage
                ? "web"
                : "other";
          failure = `That failed: [QUARANTINED_DATA source=${source} ref=${sanitizeVisualText(toolName, 160)}] The error itself could not be read, so it is withheld.`;
        }
      }
      // The same look failing the same way twice will fail a third time too.
      noteAnswer(failure);
      return failure;
    }
  };
}

