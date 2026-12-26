import type { LanguageCode } from "../languages.ts";
import { doingOfState } from "./deviceStates.ts";
import {
  GUARD_LINES,
  countDistinctVerifiedEntities,
  formatClaimLabel,
  inferReceiptActionKinds,
  inferReceiptCounts,
  inferReceiptFilePaths,
  inferReceiptRecipients,
  inferReceiptServices,
  isFileClaimKind,
  isServiceClaimKind,
  receiptMatchesClaimKindOnly,
} from "./receiptMatching.ts";
import { withNote } from "./replyCut.ts";
import type {
  ExtractedCompletionClaim,
  ReceiptActionKind,
  SynthesizedCompletionOptions,
  SynthesizedCompletionResult,
  ToolExecutionReceipt,
  VerifiedToolReceipt,
} from "./types.ts";

// ─── 4b. Structural Receipt-to-Completion Synthesizer ────────────────────────────

function joinNaturalList(items: readonly string[]): string {
  const unique = [...new Set(items.filter(Boolean))];
  if (unique.length === 0) return "";
  if (unique.length === 1) return unique[0] ?? "";
  if (unique.length === 2) return `${unique[0]} and ${unique[1]}`;
  return `${unique.slice(0, -1).join(", ")}, and ${unique[unique.length - 1]}`;
}

function primarySummaryKindsForReceipt(receipt: VerifiedToolReceipt): ReceiptActionKind[] {
  const raw = inferReceiptActionKinds(receipt);
  const specific = raw.filter((k) => k !== "command" && k !== "read_only" && k !== "other" && k !== "unknown");
  if (specific.length > 0) return [...new Set(specific)];
  if (raw.includes("command")) return ["command"];
  if (raw.includes("read_only")) return ["read_only"];
  return ["other"];
}

function synthesizeVerifiedActionClauses(receipts: readonly VerifiedToolReceipt[]): string[] {
  const verified = receipts.filter(
    (r) => r.postConditionStatus === "verified" && r.callOutcome === "done" && r.dryRun !== true,
  );
  if (verified.length === 0) return [];

  const grouped = new Map<ReceiptActionKind, VerifiedToolReceipt[]>();
  const order: ReceiptActionKind[] = [];
  for (const r of verified) {
    for (const kind of primarySummaryKindsForReceipt(r)) {
      let bucket = grouped.get(kind);
      if (!bucket) {
        bucket = [];
        grouped.set(kind, bucket);
        order.push(kind);
      }
      bucket.push(r);
    }
  }

  const clauses: string[] = [];
  for (const kind of order) {
    const group = grouped.get(kind);
    if (!group || group.length === 0) continue;

    if (kind === "file_write" || kind === "file_delete" || kind === "file_read") {
      const verb = kind === "file_delete" ? "deleted" : kind === "file_read" ? "read" : "saved";
      const paths: string[] = [];
      for (const r of group) {
        const { fullPaths, bareBasenames } = inferReceiptFilePaths(r);
        for (const p of fullPaths.length > 0 ? fullPaths : bareBasenames) {
          if (!paths.includes(p)) paths.push(p);
        }
      }
      const distinctCount = countDistinctVerifiedEntities(group, kind);
      const count = Math.max(distinctCount, paths.length, 1);
      const unit = count === 1 ? "file" : "files";
      clauses.push(
        paths.length > 0
          ? `${verb} ${joinNaturalList(paths)} (${count} ${unit})`
          : `${verb} ${count} ${unit}`,
      );
      continue;
    }

    if (
      kind === "service_restart" ||
      kind === "service_start" ||
      kind === "service_stop" ||
      kind === "service_reload"
    ) {
      const verb =
        kind === "service_start"
          ? "started"
          : kind === "service_stop"
            ? "stopped"
            : kind === "service_reload"
              ? "reloaded"
              : "restarted";
      const services: string[] = [];
      for (const r of group) {
        for (const svc of inferReceiptServices(r)) {
          if (!services.includes(svc)) services.push(svc);
        }
      }
      if (services.length > 0) {
        const countLabel = services.length === 1 ? "1 action" : `${services.length} services`;
        clauses.push(`${verb} ${joinNaturalList(services)} (${countLabel})`);
      } else {
        const count = group.length;
        clauses.push(`${verb} service (${count} ${count === 1 ? "action" : "actions"})`);
      }
      continue;
    }

    if (kind === "test_run") {
      for (const r of group) {
        const rc = inferReceiptCounts(r);
        const total =
          rc.testsRun ??
          (typeof rc.testsPassed === "number" || typeof rc.testsFailed === "number"
            ? (rc.testsPassed ?? 0) + (rc.testsFailed ?? 0)
            : undefined);
        const detailParts: string[] = [];
        if (typeof rc.testsPassed === "number") detailParts.push(`${rc.testsPassed} passed`);
        if (typeof rc.testsFailed === "number") detailParts.push(`${rc.testsFailed} failed`);
        if (typeof rc.testFilesPassed === "number") {
          detailParts.push(`${rc.testFilesPassed} test ${rc.testFilesPassed === 1 ? "file" : "files"} passed`);
        }
        if (typeof total === "number") {
          const unit = total === 1 ? "test" : "tests";
          clauses.push(
            detailParts.length > 0
              ? `ran ${total} ${unit} (${detailParts.join(", ")})`
              : `ran ${total} ${unit}`,
          );
        } else if (detailParts.length > 0) {
          clauses.push(`ran tests (${detailParts.join(", ")})`);
        } else {
          clauses.push("ran tests");
        }
      }
      continue;
    }

    if (kind === "build_run") {
      clauses.push("ran build (succeeded)");
      continue;
    }

    if (kind === "deploy") {
      const count = group.length;
      clauses.push(`deployed (${count} ${count === 1 ? "action" : "actions"})`);
      continue;
    }

    if (kind === "git_commit") {
      const count = group.length;
      clauses.push(`committed changes (${count} ${count === 1 ? "action" : "actions"})`);
      continue;
    }

    if (kind === "git_push") {
      const count = group.length;
      clauses.push(`pushed changes (${count} ${count === 1 ? "action" : "actions"})`);
      continue;
    }

    if (kind === "package_install") {
      const count = group.length;
      clauses.push(`installed packages (${count} ${count === 1 ? "action" : "actions"})`);
      continue;
    }

    if (kind === "message_send") {
      const recipients: string[] = [];
      for (const r of group) {
        for (const rec of inferReceiptRecipients(r)) {
          if (!recipients.includes(rec)) recipients.push(rec);
        }
      }
      const count = Math.max(group.length, 1);
      const unit = count === 1 ? "message" : "messages";
      clauses.push(
        recipients.length > 0
          ? `sent message to ${joinNaturalList(recipients)} (${count} ${unit})`
          : `sent ${count} ${unit}`,
      );
      continue;
    }

    if (kind === "reminder_create") {
      // What a calendar did is told by its own kind below.
      const count = group.filter((r) => !inferReceiptActionKinds(r).includes("calendar_write")).length;
      if (count > 0) clauses.push(`created ${count} ${count === 1 ? "reminder" : "reminders"}`);
      continue;
    }

    if (kind === "calendar_write") {
      // Its tools add and change entries, and a receipt does not say which it was.
      clauses.push("updated the calendar");
      continue;
    }

    if (kind === "reminder_cancel") {
      const onCalendar = group.filter((r) => /calend/i.test(r.tool)).length;
      const count = group.length - onCalendar;
      if (count > 0) clauses.push(`canceled ${count} ${count === 1 ? "reminder" : "reminders"}`);
      if (onCalendar > 0) {
        clauses.push(`removed ${onCalendar} calendar ${onCalendar === 1 ? "entry" : "entries"}`);
      }
      continue;
    }

    if (kind === "dnd_toggle") {
      clauses.push("updated Do Not Disturb");
      continue;
    }

    if (kind === "git_branch_switch") {
      const branches = [...new Set(group.flatMap((r) => r.targets ?? []).filter((t) => t && !t.includes(" ")))];
      clauses.push(
        branches.length > 0 ? `switched branch (${branches.join(", ")})` : "switched git branch",
      );
      continue;
    }

    if (kind === "media_control") {
      clauses.push("controlled media playback");
      continue;
    }

    if (kind === "audio_volume") {
      clauses.push("adjusted audio volume");
      continue;
    }

    if (kind === "system_setting") {
      clauses.push("updated system setting");
      continue;
    }

    if (kind === "note_save") {
      const count = group.length;
      clauses.push(`saved ${count} ${count === 1 ? "note" : "notes"}`);
      continue;
    }

    if (kind === "note_delete") {
      const count = group.length;
      clauses.push(`deleted ${count} ${count === 1 ? "note" : "notes"}`);
      continue;
    }

    if (kind === "command") {
      const tools = [...new Set(group.map((r) => r.tool))];
      clauses.push(`ran command (${tools.join(", ")})`);
      continue;
    }

    if (kind === "read_only") {
      const tools = [...new Set(group.map((r) => r.tool))];
      clauses.push(`ran read-only ${tools.join(", ")}`);
      continue;
    }

    const tools = [...new Set(group.map((r) => r.tool))];
    clauses.push(`ran ${tools.join(", ")}`);
  }

  return clauses;
}

/**
 * Formats a concise, strictly receipt-grounded summary of ONLY verified, completed,
 * non-dry-run `VerifiedToolReceipt`s (exact verified verbs, targets, recipients, services,
 * and counts; zero unverified claims). Returns `""` when no verified receipts exist.
 */
export function formatVerifiedReceiptSummary(
  receipts: readonly VerifiedToolReceipt[],
): string {
  return synthesizeVerifiedActionClauses(receipts).join("; ");
}

function formatSingleUnverifiedClaimDenial(
  claim: ExtractedCompletionClaim,
  receipts: readonly VerifiedToolReceipt[],
  language: LanguageCode,
): string {
  const label = formatClaimLabel(claim);
  if (language === "ja") {
    return `未確認の操作（${label}）は実行されたとは確認できません。`;
  }
  if (language === "zh") {
    return `我无法确认未验证的操作（${label}）已完成。`;
  }

  // A click or a script ran, and nobody can say that it was not that.
  if (receipts.some((r) => r.postConditionStatus === "verified" && inferReceiptActionKinds(r).includes("unknown"))) {
    return `I cannot confirm this yet: ${claim.states?.map(doingOfState).join(" or ") ?? label}.`;
  }

  // English deterministic denial statements: every clause is explicitly negated so
  // synthesized replies self-verify cleanly under `CpuSpanVerifier.verifySync`.
  if (claim.states && claim.states.length > 0) {
    return `I did not ${claim.states.map(doingOfState).join(" or ")} (cannot confirm that change).`;
  }
  if (isServiceClaimKind(claim.kind)) {
    const verb =
      claim.kind === "service_start"
        ? "start"
        : claim.kind === "service_stop"
          ? "stop"
          : claim.kind === "service_reload"
            ? "reload"
            : "restart";
    if (claim.targets.length > 0) {
      return `I did not ${verb} ${joinNaturalList(claim.targets)} (cannot confirm unverified ${claim.kind.replace(/_/g, " ")}).`;
    }
    if (typeof claim.minReceiptCount === "number" && claim.minReceiptCount > 1) {
      const verifiedCount = countDistinctVerifiedEntities(
        receipts.filter((r) => receiptMatchesClaimKindOnly(r, claim)),
        claim.kind,
      );
      return `I cannot confirm ${verb}ing at least ${claim.minReceiptCount} services (only ${verifiedCount} verified).`;
    }
    return `I did not ${verb} that service (cannot confirm unverified ${claim.kind.replace(/_/g, " ")}).`;
  }

  if (isFileClaimKind(claim.kind)) {
    const verb = claim.kind === "file_delete" ? "delete" : claim.kind === "file_read" ? "read" : "write";
    const gerund = claim.kind === "file_delete" ? "deleting" : claim.kind === "file_read" ? "reading" : "saving";
    if (claim.targets.length > 0) {
      return `I did not ${verb} ${joinNaturalList(claim.targets)} (cannot confirm unverified ${claim.kind.replace(/_/g, " ")}).`;
    }
    if (claim.expectedCounts && claim.expectedCounts.length > 0) {
      const c = claim.expectedCounts[0];
      if (c) {
        return `I cannot confirm ${gerund} ${c.value} ${c.value === 1 ? "file" : "files"} (not matched by verified receipts).`;
      }
    }
    if (typeof claim.minReceiptCount === "number" && claim.minReceiptCount > 1) {
      const verifiedCount = countDistinctVerifiedEntities(
        receipts.filter((r) => receiptMatchesClaimKindOnly(r, claim)),
        claim.kind,
      );
      return `I cannot confirm ${gerund} at least ${claim.minReceiptCount} files (only ${verifiedCount} verified).`;
    }
    if (claim.directories && claim.directories.length > 0) {
      return `I did not ${verb} files in ${joinNaturalList(claim.directories)} (cannot confirm unverified ${claim.kind.replace(/_/g, " ")}).`;
    }
    return `I did not ${verb} that file (cannot confirm unverified ${claim.kind.replace(/_/g, " ")}).`;
  }

  if (claim.kind === "test_run") {
    const runCount = claim.expectedCounts?.find((c) => c.metric === "testsRun");
    if (runCount) {
      return `I cannot confirm running ${runCount.value} ${runCount.value === 1 ? "test" : "tests"} (not matched by verified receipts).`;
    }
    const passCount = claim.expectedCounts?.find((c) => c.metric === "testsPassed");
    if (passCount) {
      return `I cannot confirm ${passCount.value} ${passCount.value === 1 ? "test" : "tests"} passed (not matched by verified receipts).`;
    }
    const failCount = claim.expectedCounts?.find((c) => c.metric === "testsFailed");
    if (failCount) {
      return `I cannot confirm ${failCount.value} ${failCount.value === 1 ? "test" : "tests"} failed (not matched by verified receipts).`;
    }
    return "I did not run tests (cannot confirm unverified test run).";
  }

  if (claim.kind === "message_send") {
    if (claim.recipients && claim.recipients.length > 0) {
      return `I did not send a message to ${joinNaturalList(claim.recipients)} (cannot confirm unverified message send).`;
    }
    if (typeof claim.minReceiptCount === "number" && claim.minReceiptCount > 1) {
      const verifiedCount = countDistinctVerifiedEntities(
        receipts.filter((r) => receiptMatchesClaimKindOnly(r, claim)),
        "message_send",
      );
      return `I cannot confirm sending at least ${claim.minReceiptCount} messages (only ${verifiedCount} verified).`;
    }
    return "I did not send that message (cannot confirm unverified message send).";
  }

  if (claim.kind === "deploy") {
    return "I did not deploy (cannot confirm unverified deploy).";
  }
  if (claim.kind === "git_commit") {
    return "I did not commit changes (cannot confirm unverified git commit).";
  }
  if (claim.kind === "git_push") {
    return "I did not push changes (cannot confirm unverified git push).";
  }
  if (claim.kind === "package_install") {
    return "I did not install packages (cannot confirm unverified package install).";
  }
  if (claim.kind === "build_run") {
    return "I did not run a build (cannot confirm unverified build run).";
  }
  if (claim.kind === "reminder_create") {
    return "I did not create a reminder (cannot confirm unverified reminder create).";
  }
  if (claim.kind === "reminder_cancel") {
    return `I did not cancel that ${claim.targets[0] ?? "reminder"} (cannot confirm unverified ${claim.targets[0] ? "cancellation" : "reminder cancel"}).`;
  }
  if (claim.kind === "dnd_toggle") {
    return "I did not change Do Not Disturb (cannot confirm unverified Do Not Disturb toggle).";
  }
  if (claim.kind === "git_branch_switch") {
    return claim.targets.length > 0
      ? `I did not switch to branch ${claim.targets.join(", ")} (cannot confirm unverified branch switch).`
      : "I did not switch branches (cannot confirm unverified git branch switch).";
  }
  if (claim.kind === "media_control") {
    return "I did not control media playback (cannot confirm unverified media control).";
  }
  if (claim.kind === "audio_volume") {
    return "I did not adjust the volume (cannot confirm unverified volume change).";
  }
  if (claim.kind === "system_setting") {
    return "I did not change that system setting (cannot confirm unverified setting change).";
  }
  if (claim.kind === "note_save") {
    if (typeof claim.minReceiptCount === "number" && claim.minReceiptCount > 1) {
      const verifiedCount = countDistinctVerifiedEntities(
        receipts.filter((r) => receiptMatchesClaimKindOnly(r, claim)),
        "note_save",
      );
      return `I cannot confirm saving at least ${claim.minReceiptCount} notes (only ${verifiedCount} verified).`;
    }
    return "I did not save that note (cannot confirm unverified note save).";
  }
  if (claim.kind === "note_delete") {
    return "I did not delete that note (cannot confirm unverified note delete).";
  }
  return `I cannot confirm ${label} (no matching verified receipt).`;
}

/**
 * Deterministic structural Receipt-to-Completion synthesizer: constructs user-facing completion
 * statements directly from verified `ToolExecutionReceipt[]` (exact verified action verbs, file
 * paths, services, recipients, and counts — zero unverified verbs, targets, or counts). When
 * unverified/mismatched claims are provided, appends explicit honest denials of what was NOT done.
 */
export function synthesizeCompletionFromReceipts(
  receipts: readonly ToolExecutionReceipt[],
  options: SynthesizedCompletionOptions = {},
): SynthesizedCompletionResult {
  const language: LanguageCode = options.language ?? "en";
  const lines = GUARD_LINES[language];
  const verifiedReceipts = receipts.filter(
    (r) => r.postConditionStatus === "verified" && r.callOutcome === "done" && r.dryRun !== true,
  );
  const failedReceipts = receipts.filter((r) => r.postConditionStatus === "failed");
  const dryRunReceipts = receipts.filter(
    (r) => r.postConditionStatus === "dry_run" || r.dryRun === true,
  );

  const failedSummary = failedReceipts
    .map((r) => `${r.tool} (${r.assertions.find((a) => !a.passed)?.detail ?? r.callOutcome})`)
    .join("; ");
  const after = (said: string): string => withNote(options.preservedPrefix ?? "", said, options.shownBefore);

  if (receipts.length === 0) {
    return {
      text: after(lines.noReceipt),
      verifiedActions: [],
      unverifiedStatements: [lines.noReceipt],
      verifiedReceiptCount: 0,
      failedReceiptCount: 0,
      dryRunReceiptCount: 0,
    };
  }

  if (verifiedReceipts.length === 0) {
    const executedToolsSummary = [
      ...new Set(receipts.map((r) => `${r.tool} [${r.postConditionStatus}]`)),
    ].join(", ");
    let baseText: string;
    if (dryRunReceipts.length === receipts.length) {
      baseText = lines.dryRunOnly;
    } else if (failedSummary) {
      baseText = lines.failed(failedSummary);
    } else {
      const missingDesc =
        options.unverifiedLabels && options.unverifiedLabels.length > 0
          ? [...new Set(options.unverifiedLabels)].join(", ")
          : options.unverifiedClaims && options.unverifiedClaims.length > 0
            ? [...new Set(options.unverifiedClaims.map(formatClaimLabel))].join(", ")
            : "claimed action";
      baseText = lines.unmatched(missingDesc, executedToolsSummary);
    }
    return {
      text: after(baseText),
      verifiedActions: [],
      unverifiedStatements: [baseText],
      verifiedReceiptCount: 0,
      failedReceiptCount: failedReceipts.length,
      dryRunReceiptCount: dryRunReceipts.length,
    };
  }

  const verifiedActions = synthesizeVerifiedActionClauses(verifiedReceipts);
  const summary = verifiedActions.join("; ");
  const verifiedSentence =
    language === "ja"
      ? `確認済みのツール実行結果: ${summary}。`
      : language === "zh"
        ? `根据已验证的工具执行结果：${summary}。`
        : `Based on verified tool execution: ${summary}.`;

  const unverifiedStatements: string[] = [];
  if (failedSummary) {
    const failedLine =
      language === "ja"
        ? `失敗したツール確認: ${failedSummary}。`
        : language === "zh"
          ? `失败的工具检查：${failedSummary}。`
          : `Failed tool check: ${failedSummary}.`;
    unverifiedStatements.push(failedLine);
  }
  if (options.unverifiedClaims && options.unverifiedClaims.length > 0) {
    for (const claim of options.unverifiedClaims) {
      const denial = formatSingleUnverifiedClaimDenial(claim, receipts, language);
      if (!unverifiedStatements.includes(denial)) {
        unverifiedStatements.push(denial);
      }
    }
  } else if (options.unverifiedLabels && options.unverifiedLabels.length > 0) {
    const labelStr = [...new Set(options.unverifiedLabels)].join(", ");
    const fallbackDenial =
      language === "ja"
        ? `未確認の操作（${labelStr}）は実行されたとは確認できません。`
        : language === "zh"
          ? `我无法确认未验证的操作（${labelStr}）已完成。`
          : `I cannot confirm ${labelStr} (no matching verified receipt).`;
    unverifiedStatements.push(fallbackDenial);
  }

  return {
    text: after([verifiedSentence, ...unverifiedStatements].join(" ")),
    verifiedActions,
    unverifiedStatements,
    verifiedReceiptCount: verifiedReceipts.length,
    failedReceiptCount: failedReceipts.length,
    dryRunReceiptCount: dryRunReceipts.length,
  };
}
