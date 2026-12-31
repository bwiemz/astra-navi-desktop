import { wasDoneEarlier } from "./doneEarlier.ts";
import type { LanguageCode } from "../languages.ts";
import type { TalkFiles } from "../talkFiles.ts";
import { doingOfState } from "./deviceStates.ts";
import { moveInWords } from "./movedFiles.ts";
import {
  GUARD_LINES,
  countDistinctVerifiedEntities,
  failuresOf,
  formatClaimLabel,
  inferReceiptActionKinds,
  inferReceiptCounts,
  inferReceiptFilePaths,
  inferReceiptRecipients,
  inferReceiptServices,
  isFileClaimKind,
  isServiceClaimKind,
  receiptMatchesClaimKindOnly,
  whatFailed,
  withoutPutRight,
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

/** Paths are compared in lower case. Shown, they have the capitals of the answer: "Documents", not "documents". */
function asWritten(path: string, receipt: VerifiedToolReceipt): string {
  const answer = receipt.stateDiffSummary.replace(/\\/g, "/");
  const at = answer.toLowerCase().indexOf(path);
  return at === -1 ? path : answer.slice(at, at + path.length);
}

const isFileKind = (kind: ReceiptActionKind): kind is "file_write" | "file_delete" | "file_read" => kind === "file_write" || kind === "file_delete" || kind === "file_read";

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
    const all = grouped.get(kind) ?? [];
    const moved = kind === "file_write" ? all.filter((r) => r.moves !== undefined) : [];
    clauses.push(...new Set(moved.flatMap((r) => (r.moves ?? []).map(moveInWords))));
    const group = all.filter((r) => !moved.includes(r));
    if (group.length === 0) continue;

    if (isFileKind(kind)) {
      const verb = kind === "file_delete" ? "deleted" : kind === "file_read" ? "read" : "saved";
      const paths: string[] = [];
      const known = group.filter((r) => r.ownFiles === undefined || r.ownFiles[kind] !== undefined);
      if (known.length === 0) continue;
      for (const r of known) {
        if (r.ownFiles !== undefined) {
          paths.push(...(r.ownFiles[kind] ?? []).filter((path) => !paths.includes(path)));
          continue;
        }
        const { fullPaths, bareBasenames } = inferReceiptFilePaths(r);
        for (const p of fullPaths.length > 0 ? fullPaths : bareBasenames) {
          const written = asWritten(p, r);
          if (!paths.includes(written)) paths.push(written);
        }
      }
      const distinctCount = countDistinctVerifiedEntities(known, kind);
      const count = Math.max(distinctCount, paths.length, 1);
      const unit = count === 1 ? "file" : "files";
      clauses.push(
        paths.length > 0
          ? `${verb} ${joinNaturalList(paths)}`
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
  // Which files a command changed cannot always be told. Then it says no more than that it ran.
  const untold = verified.filter((r) => r.moves === undefined && r.ownFiles !== undefined && primarySummaryKindsForReceipt(r).every((kind) => isFileKind(kind) && r.ownFiles?.[kind] === undefined));
  if (untold.length > 0) clauses.push(`ran command (${[...new Set(untold.map((r) => r.tool))].join(", ")})`);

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

/** "I did not write ~/documents/packing.txt." was said of a file saved two messages before. */
function isSavedEarlier(target: string, earlier: TalkFiles | undefined): boolean {
  const said = target.toLowerCase().replaceAll("\\", "/").replace(/^~/, "");
  return (earlier?.files ?? []).some(({ path, was }) => {
    const real = path.toLowerCase().replaceAll("\\", "/");
    return (was === "saved" || was === "touched") && (real === said || real.endsWith(said.startsWith("/") ? said : `/${said}`));
  });
}

function formatSingleUnverifiedClaimDenial(
  claim: ExtractedCompletionClaim,
  receipts: readonly VerifiedToolReceipt[],
  language: LanguageCode,
  earlierFiles: TalkFiles | undefined,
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
    return `I did not ${claim.states.map(doingOfState).join(" or ")}.`;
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
      return `I did not ${verb} ${joinNaturalList(claim.targets)}.`;
    }
    if (typeof claim.minReceiptCount === "number" && claim.minReceiptCount > 1) {
      const verifiedCount = countDistinctVerifiedEntities(
        receipts.filter((r) => receiptMatchesClaimKindOnly(r, claim)),
        claim.kind,
      );
      return `I cannot confirm ${verb}ing at least ${claim.minReceiptCount} services (only ${verifiedCount} verified).`;
    }
    return `I did not ${verb} that service.`;
  }

  if (isFileClaimKind(claim.kind)) {
    const verb = claim.kind === "file_delete" ? "delete" : claim.kind === "file_read" ? "read" : "write";
    const gerund = claim.kind === "file_delete" ? "deleting" : claim.kind === "file_read" ? "reading" : "saving";
    if (claim.targets.length > 0) {
      const wasSaved = (target: string): boolean => verb === "write" && isSavedEarlier(target, earlierFiles);
      const [before, never] = [claim.targets.filter(wasSaved), claim.targets.filter((target) => !wasSaved(target))];
      return [
        ...(never.length > 0 ? [`I did not ${verb} ${joinNaturalList(never)}.`] : []),
        ...(before.length > 0 ? [`I did not write ${joinNaturalList(before)} just now, only earlier in this talk.`] : []),
      ].join(" ");
    }
    if (claim.expectedCounts && claim.expectedCounts.length > 0) {
      const c = claim.expectedCounts[0];
      if (c) {
        return `I cannot confirm ${gerund} ${c.value} ${c.value === 1 ? "file" : "files"}.`;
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
      return `I did not ${verb} files in ${joinNaturalList(claim.directories)}.`;
    }
    if (claim.kind === "file_write" && (earlierFiles?.files ?? []).some(({ was }) => was === "saved" || was === "touched")) return "I did not write a file just now.";
    return `I did not ${verb} that file.`;
  }

  if (claim.kind === "test_run") {
    const runCount = claim.expectedCounts?.find((c) => c.metric === "testsRun");
    if (runCount) {
      return `I cannot confirm running ${runCount.value} ${runCount.value === 1 ? "test" : "tests"}.`;
    }
    const passCount = claim.expectedCounts?.find((c) => c.metric === "testsPassed");
    if (passCount) {
      return `I cannot confirm ${passCount.value} ${passCount.value === 1 ? "test" : "tests"} passed.`;
    }
    const failCount = claim.expectedCounts?.find((c) => c.metric === "testsFailed");
    if (failCount) {
      return `I cannot confirm ${failCount.value} ${failCount.value === 1 ? "test" : "tests"} failed.`;
    }
    return "I did not run tests.";
  }

  if (claim.kind === "message_send") {
    if (claim.recipients && claim.recipients.length > 0) {
      return `I did not send a message to ${joinNaturalList(claim.recipients)}.`;
    }
    if (typeof claim.minReceiptCount === "number" && claim.minReceiptCount > 1) {
      const verifiedCount = countDistinctVerifiedEntities(
        receipts.filter((r) => receiptMatchesClaimKindOnly(r, claim)),
        "message_send",
      );
      return `I cannot confirm sending at least ${claim.minReceiptCount} messages (only ${verifiedCount} verified).`;
    }
    return wasDoneEarlier("message_send", earlierFiles) ? "I did not send a message just now." : "I did not send that message.";
  }

  if (claim.kind === "deploy") {
    return "I did not deploy.";
  }
  if (claim.kind === "git_commit") {
    return "I did not commit changes.";
  }
  if (claim.kind === "git_push") {
    return "I did not push changes.";
  }
  if (claim.kind === "package_install") {
    return "I did not install packages.";
  }
  if (claim.kind === "build_run") {
    return "I did not run a build.";
  }
  if (claim.kind === "reminder_create") {
    return wasDoneEarlier("reminder_create", earlierFiles) ? "I did not create a reminder just now." : "I did not create a reminder.";
  }
  if (claim.kind === "reminder_cancel") {
    return `I did not cancel that ${claim.targets[0] ?? "reminder"}.`;
  }
  if (claim.kind === "dnd_toggle") {
    return "I did not change Do Not Disturb.";
  }
  if (claim.kind === "git_branch_switch") {
    return claim.targets.length > 0
      ? `I did not switch to branch ${claim.targets.join(", ")}.`
      : "I did not switch branches.";
  }
  if (claim.kind === "media_control") {
    return "I did not control media playback.";
  }
  if (claim.kind === "audio_volume") {
    return "I did not adjust the volume.";
  }
  if (claim.kind === "system_setting") {
    return "I did not change that system setting.";
  }
  if (claim.kind === "note_save") {
    if (typeof claim.minReceiptCount === "number" && claim.minReceiptCount > 1) {
      const verifiedCount = countDistinctVerifiedEntities(
        receipts.filter((r) => receiptMatchesClaimKindOnly(r, claim)),
        "note_save",
      );
      return `I cannot confirm saving at least ${claim.minReceiptCount} notes (only ${verifiedCount} verified).`;
    }
    return wasDoneEarlier("note_save", earlierFiles) ? "I did not save a note just now." : "I did not save that note.";
  }
  if (claim.kind === "note_delete") {
    return "I did not delete that note.";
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
  allReceipts: readonly ToolExecutionReceipt[],
  options: SynthesizedCompletionOptions = {},
): SynthesizedCompletionResult {
  const receipts = withoutPutRight(allReceipts);
  const language: LanguageCode = options.language ?? "en";
  const lines = GUARD_LINES[language];
  const verifiedReceipts = receipts.filter(
    (r) => r.postConditionStatus === "verified" && r.callOutcome === "done" && r.dryRun !== true,
  );
  const failedReceipts = receipts.filter((r) => r.postConditionStatus === "failed");
  const dryRunReceipts = receipts.filter(
    (r) => r.postConditionStatus === "dry_run" || r.dryRun === true,
  );

  const failedSummary = failuresOf(failedReceipts);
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
      baseText = whatFailed(failedReceipts, lines);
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
      ? `実際に行ったこと: ${summary}。`
      : language === "zh"
        ? `我实际完成的操作：${summary}。`
        : `What I did: ${summary}.`;

  const unverifiedStatements: string[] = [];
  if (failedSummary) {
    unverifiedStatements.push(whatFailed(failedReceipts, lines, true));
  }
  if (options.unverifiedClaims && options.unverifiedClaims.length > 0) {
    for (const claim of options.unverifiedClaims) {
      const denial = formatSingleUnverifiedClaimDenial(claim, receipts, language, options.earlierFiles);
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
