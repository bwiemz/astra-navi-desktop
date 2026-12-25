import type { LanguageCode } from "../languages.ts";
import { backsState, sameThing } from "./deviceStates.ts";
import { classifyReceiptEvidence, extractReceiptCounts } from "./receiptEvidence.ts";
import {
  addRecipientTokens,
  extractRawFileTargetsFromText,
  extractReceiptRecipientsFromResult,
  extractServiceCommandsFromShell,
  hasDirectoryPrefix,
  isAbsolutePathTarget,
  normalizePathTarget,
  normalizeTargetToken,
} from "./receiptTargets.ts";
import type {
  CompletionClaimKind,
  ExtractedCompletionClaim,
  GuardLines,
  ReceiptActionKind,
  ReceiptCounts,
  VerifiedToolReceipt,
} from "./types.ts";

export function inferReceiptActionKinds(receipt: VerifiedToolReceipt): ReceiptActionKind[] {
  if (Array.isArray(receipt.actionKinds) && receipt.actionKinds.length > 0) {
    return receipt.actionKinds;
  }
  return classifyReceiptEvidence(receipt.tool, null, "", receipt.stateDiffSummary).actionKinds;
}

export function inferReceiptFilePaths(receipt: VerifiedToolReceipt): {
  fullPaths: string[];
  bareBasenames: string[];
} {
  const fullPaths = new Set<string>();
  const bareBasenames = new Set<string>();
  const rawSources: string[] = [];

  if (Array.isArray(receipt.filePaths) && receipt.filePaths.length > 0) {
    rawSources.push(...receipt.filePaths);
  } else {
    for (const t of receipt.targets ?? []) rawSources.push(t);
    for (const extracted of extractRawFileTargetsFromText(receipt.stateDiffSummary)) {
      rawSources.push(extracted);
    }
  }

  for (const raw of rawSources) {
    const norm = normalizePathTarget(raw);
    if (!norm) continue;
    if (hasDirectoryPrefix(norm)) {
      fullPaths.add(norm);
    } else {
      bareBasenames.add(norm);
    }
  }
  return { fullPaths: [...fullPaths], bareBasenames: [...bareBasenames] };
}

const HOME_ABS_PREFIX_RE = /^\/(?:(?:home|users)\/[^/]+|root)\//;

function stripHomeAbsPrefix(rp: string): string | null {
  return HOME_ABS_PREFIX_RE.test(rp) ? rp.replace(HOME_ABS_PREFIX_RE, "") : null;
}

function receiptMatchesFileTargets(
  receipt: VerifiedToolReceipt,
  claimTargets: readonly string[],
  claimedDirectories: readonly string[],
): boolean {
  if (claimTargets.length === 0 && claimedDirectories.length === 0) return true;
  const { fullPaths, bareBasenames } = inferReceiptFilePaths(receipt);
  const matchesDirHint = (rp: string): boolean => {
    if (claimedDirectories.length === 0) return true;
    return claimedDirectories.some((dir) => {
      const normDir = normalizePathTarget(dir);
      if (normDir.startsWith("~/")) {
        const homeSuffix = normDir.slice(2);
        const homeRest = stripHomeAbsPrefix(rp);
        return (
          rp === normDir ||
          rp.startsWith(`${normDir}/`) ||
          (homeRest !== null && (homeRest === homeSuffix || homeRest.startsWith(`${homeSuffix}/`)))
        );
      }
      if (!isAbsolutePathTarget(normDir)) {
        return (
          rp === normDir ||
          rp.startsWith(`${normDir}/`) ||
          rp.includes(`/${normDir}/`)
        );
      }
      return rp === normDir || rp.startsWith(`${normDir}/`);
    });
  };

  if (claimTargets.length === 0) {
    return fullPaths.some((rp) => matchesDirHint(rp));
  }

  for (const rawClaimed of claimTargets) {
    const claimed = normalizePathTarget(rawClaimed);
    if (!claimed) continue;
    if (claimed.startsWith("~/")) {
      const homeRel = claimed.slice(2);
      const matched = fullPaths.some((rp) => {
        const homeRest = stripHomeAbsPrefix(rp);
        return (rp === claimed || homeRest === homeRel) && matchesDirHint(rp);
      });
      if (!matched) return false;
    } else if (isAbsolutePathTarget(claimed)) {
      // Explicit absolute path (e.g. `/beta/notes.md`): require exact normalized full path match!
      // NEVER match basename-only (`notes.md`) against a different directory (`/alpha/notes.md`).
      if (!fullPaths.some((rp) => rp === claimed && matchesDirHint(rp))) {
        return false;
      }
    } else if (hasDirectoryPrefix(claimed)) {
      // Explicit relative directory prefix (e.g. `beta/notes.md`): match exact or `/beta/notes.md` suffix.
      if (!fullPaths.some((rp) => (rp === claimed || rp.endsWith(`/${claimed}`)) && matchesDirHint(rp))) {
        return false;
      }
    } else if (claimedDirectories.length > 0) {
      // Basename + explicit directory hint (e.g. `notes.md in /beta`): require full path inside that dir.
      if (!fullPaths.some((rp) => (rp === claimed || rp.endsWith(`/${claimed}`)) && matchesDirHint(rp))) {
        return false;
      }
    } else {
      // Unambiguous bare basename (`notes.md`) with no conflicting directory claimed.
      const matched =
        fullPaths.some((rp) => rp === claimed || rp.endsWith(`/${claimed}`)) ||
        bareBasenames.includes(claimed);
      if (!matched) return false;
    }
  }
  return true;
}

function normalizeServiceAlias(name: string): string {
  const clean = normalizeTargetToken(name).replace(/\.service$/i, "");
  if (clean === "postgresql") return "postgres";
  if (clean === "redis-server") return "redis";
  if (clean === "mongodb") return "mongo";
  if (clean === "apache2") return "apache";
  if (clean === "sshd") return "ssh";
  if (clean === "smbd" || clean === "smb") return "samba";
  return clean;
}

export function inferReceiptServices(receipt: VerifiedToolReceipt): string[] {
  const out = new Set<string>();
  if (Array.isArray(receipt.serviceTargets) && receipt.serviceTargets.length > 0) {
    for (const s of receipt.serviceTargets) out.add(normalizeServiceAlias(s));
    return [...out];
  }
  for (const t of receipt.targets ?? []) {
    const clean = normalizeTargetToken(t);
    if (clean && !clean.includes(" ")) out.add(normalizeServiceAlias(clean));
  }
  for (const sc of extractServiceCommandsFromShell(receipt.stateDiffSummary)) {
    if (sc.service) out.add(normalizeServiceAlias(sc.service));
  }
  return [...out];
}

function receiptMatchesServiceTargets(
  receipt: VerifiedToolReceipt,
  claimTargets: readonly string[],
): boolean {
  if (claimTargets.length === 0) return true;
  const verifiedServices = inferReceiptServices(receipt);
  if (verifiedServices.length === 0) return false;
  for (const raw of claimTargets) {
    const wanted = normalizeServiceAlias(raw);
    if (!wanted) continue;
    if (!verifiedServices.includes(wanted)) return false;
  }
  return true;
}

export function inferReceiptRecipients(receipt: VerifiedToolReceipt): string[] {
  const out = new Set<string>();
  if (Array.isArray(receipt.recipients) && receipt.recipients.length > 0) {
    for (const r of receipt.recipients) out.add(r.trim().toLowerCase());
  } else {
    for (const t of receipt.targets ?? []) {
      addRecipientTokens(out, t);
    }
    extractReceiptRecipientsFromResult(receipt.stateDiffSummary, out);
  }
  return [...out];
}

function singleRecipientMatches(claimedRaw: string, verifiedRecipients: readonly string[]): boolean {
  const claimed = claimedRaw.trim().toLowerCase().replace(/^@/, "");
  if (!claimed) return true;
  if (verifiedRecipients.length === 0) return false;
  const claimedIsEmail = claimed.includes("@");
  const claimedIsChannel = claimed.startsWith("#");

  for (const rawVerified of verifiedRecipients) {
    const vr = rawVerified.trim().toLowerCase();
    if (!vr) continue;
    const vrNoAt = vr.replace(/^@/, "");
    const vrIsEmail = vr.includes("@");

    if (claimedIsEmail) {
      if (vrIsEmail && vr === claimed) return true;
      continue;
    }
    if (claimedIsChannel) {
      if (vr === claimed || vr === claimed.slice(1)) return true;
      continue;
    }
    if (vrNoAt === claimed) return true;
    if (vrIsEmail) {
      const localPart = vr.slice(0, vr.indexOf("@"));
      if (localPart === claimed) return true;
      const localTokens = localPart.split(/[._-]+/).filter(Boolean);
      const claimTokens = claimed.split(/\s+/).filter(Boolean);
      if (claimTokens.length > 0 && claimTokens.every((ct) => localTokens.includes(ct))) {
        return true;
      }
    } else {
      const vrTokens = vrNoAt.split(/[\s._-]+/).filter(Boolean);
      const claimTokens = claimed.split(/\s+/).filter(Boolean);
      if (claimTokens.length > 0 && claimTokens.every((ct) => vrTokens.includes(ct))) {
        return true;
      }
    }
  }
  return false;
}

function receiptMatchesRecipients(
  receipt: VerifiedToolReceipt,
  claimedRecipients: readonly string[] | undefined,
): boolean {
  if (!claimedRecipients || claimedRecipients.length === 0) return true;
  const verifiedRecipients = inferReceiptRecipients(receipt);
  return claimedRecipients.every((cr) => singleRecipientMatches(cr, verifiedRecipients));
}

function receiptHasNoteLikePath(receipt: VerifiedToolReceipt): boolean {
  const { fullPaths, bareBasenames } = inferReceiptFilePaths(receipt);
  return [...fullPaths, ...bareBasenames].some((p) => /\bnotes?\b|\.(?:md|txt)$/i.test(p));
}

export function inferReceiptCounts(receipt: VerifiedToolReceipt): ReceiptCounts {
  if (receipt.counts) return receipt.counts;
  const kinds = new Set(inferReceiptActionKinds(receipt));
  return extractReceiptCounts(receipt.tool.toLowerCase(), null, "", receipt.stateDiffSummary, kinds) ?? {};
}

export function isServiceClaimKind(kind: CompletionClaimKind): boolean {
  return (
    kind === "service_start" ||
    kind === "service_stop" ||
    kind === "service_restart" ||
    kind === "service_reload"
  );
}

export function isFileClaimKind(kind: CompletionClaimKind): boolean {
  return kind === "file_write" || kind === "file_delete" || kind === "file_read";
}

function receiptExecutedForFailedRun(receipt: VerifiedToolReceipt): boolean {
  if (receipt.dryRun === true) return false;
  // Tests that ran and failed make the whole call a failed one; that they ran, their own count tells.
  if (receipt.callOutcome === "failed" && (inferReceiptCounts(receipt).testsFailed ?? 0) > 0) return true;
  if (receipt.callOutcome !== "done") return false;
  if (receipt.postConditionStatus === "verified") return true;
  if (receipt.postConditionStatus !== "failed") return false;
  // Never accept a test run where 0 tests ran (e.g. "0 passed 0 failed", "no tests found").
  if (receipt.assertions.some((a) => a.check === "tests_actually_ran" && !a.passed)) {
    return false;
  }
  const counts = inferReceiptCounts(receipt);
  const hasCountEvidence =
    typeof counts.testsFailed === "number" ||
    typeof counts.testsPassed === "number" ||
    typeof counts.testFilesPassed === "number";
  const hasExitCodeEvidence = receipt.assertions.some((a) => a.check === "exit_code_zero");
  return hasCountEvidence || hasExitCodeEvidence;
}

export function receiptMatchesClaimKindOnly(
  receipt: VerifiedToolReceipt,
  claim: ExtractedCompletionClaim,
): boolean {
  const eligible =
    claim.allowFailedExecution === true
      ? receiptExecutedForFailedRun(receipt)
      : receipt.postConditionStatus === "verified" &&
        receipt.callOutcome === "done" &&
        receipt.dryRun !== true;
  if (!eligible) return false;
  const kinds = inferReceiptActionKinds(receipt);
  const kindMatches =
    kinds.includes(claim.kind) ||
    (claim.acceptableKinds?.some((ak) => kinds.includes(ak)) ?? false) ||
    (claim.kind === "command" && (kinds.includes("test_run") || kinds.includes("build_run"))) ||
    (claim.kind === "file_write" && claim.allowNoteSaveFallback === true &&
      (kinds.includes("note_save") || kinds.includes("reminder_create"))) ||
    (claim.kind === "note_save" &&
      kinds.includes("file_write") &&
      (claim.targets.length > 0 || receiptHasNoteLikePath(receipt)));
  if (!kindMatches) return false;
  if (claim.kind === "test_run" && claim.allowFailedExecution !== true) {
    const counts = inferReceiptCounts(receipt);
    if (typeof counts.testsFailed === "number" && counts.testsFailed > 0) {
      return false;
    }
  }
  return true;
}

export function countDistinctVerifiedEntities(
  matching: readonly VerifiedToolReceipt[],
  kind: CompletionClaimKind,
): number {
  if (isFileClaimKind(kind)) {
    const distinctPaths = new Set<string>();
    const unpathedReceiptIds = new Set<string>();
    let batchCount = 0;
    for (const r of matching) {
      const rc = inferReceiptCounts(r);
      const countVal =
        kind === "file_delete"
          ? rc.filesDeleted
          : kind === "file_read"
            ? rc.filesRead
            : (rc.filesWritten ?? rc.filesCreated);
      if (typeof countVal === "number" && countVal > 1) {
        batchCount += countVal;
        continue;
      }
      const { fullPaths, bareBasenames } = inferReceiptFilePaths(r);
      const keys = fullPaths.length > 0 ? fullPaths : bareBasenames;
      if (keys.length > 0) {
        for (const k of keys) distinctPaths.add(k);
      } else {
        unpathedReceiptIds.add(r.receiptId);
      }
    }
    return distinctPaths.size + unpathedReceiptIds.size + batchCount;
  }
  if (isServiceClaimKind(kind)) {
    const services = new Set<string>();
    const unservicedIds = new Set<string>();
    for (const r of matching) {
      const svcs = inferReceiptServices(r);
      if (svcs.length > 0) {
        for (const s of svcs) services.add(s);
      } else {
        unservicedIds.add(r.receiptId);
      }
    }
    return services.size + unservicedIds.size;
  }
  if (kind === "message_send") {
    const recipients = new Set<string>();
    const unrecIds = new Set<string>();
    for (const r of matching) {
      const recs = inferReceiptRecipients(r);
      if (recs.length > 0) {
        for (const rec of recs) recipients.add(rec);
      } else {
        unrecIds.add(r.receiptId);
      }
    }
    return recipients.size + unrecIds.size;
  }
  return new Set(matching.map((r) => r.receiptId)).size;
}

function receiptMatchesClaimBase(
  receipt: VerifiedToolReceipt,
  claim: ExtractedCompletionClaim,
): boolean {
  if (!receiptMatchesClaimKindOnly(receipt, claim)) return false;

  if (
    isFileClaimKind(claim.kind) ||
    ((claim.kind === "note_save" || claim.kind === "note_delete") &&
      (claim.targets.length > 0 || (claim.directories?.length ?? 0) > 0))
  ) {
    if (!receiptMatchesFileTargets(receipt, claim.targets, claim.directories ?? [])) {
      return false;
    }
  } else if (isServiceClaimKind(claim.kind)) {
    if (!receiptMatchesServiceTargets(receipt, claim.targets)) {
      return false;
    }
  } else if (claim.kind === "git_branch_switch" && claim.targets.length > 0) {
    const recTargets = new Set((receipt.targets ?? []).map((t) => normalizeTargetToken(t)));
    const summaryLower = receipt.stateDiffSummary.toLowerCase();
    const matched = claim.targets.every((rawBranch) => {
      const branch = normalizeTargetToken(rawBranch);
      if (!branch) return true;
      return recTargets.has(branch) || summaryLower.includes(branch);
    });
    if (!matched) return false;
  }
  if (claim.kind === "message_send") {
    if (!receiptMatchesRecipients(receipt, claim.recipients)) {
      return false;
    }
  }
  return true;
}

function worked(receipt: VerifiedToolReceipt): boolean {
  return (
    receipt.postConditionStatus === "verified" && receipt.callOutcome === "done" && receipt.dryRun !== true
  );
}

/**
 * Her own reminders, agenda and notes are only ever changed by a call that is about them, and tests
 * only pass where tests ran. A build script that says nothing of the kind did not do these.
 */
const NEVER_BY_THE_WAY: ReadonlySet<ReceiptActionKind> = new Set([
  "reminder_create",
  "reminder_cancel",
  "calendar_write",
  "note_save",
  "note_delete",
  "test_run",
]);

/** Kinds that say how a call was made, and nothing of what it was for. */
const SAYS_NOTHING_OF_ITS_AIM: ReadonlySet<ReceiptActionKind> = new Set([
  "command",
  "read_only",
  "other",
  "unknown",
]);

/** True when a call was made for one of these kinds, as its effects or, unread, its own words say. */
function aimedAt(receipt: VerifiedToolReceipt, kinds: readonly ReceiptActionKind[]): boolean {
  const effects = inferReceiptActionKinds(receipt);
  const aims = effects.includes("unknown") ? [...effects, ...(receipt.namedKinds ?? [])] : effects;
  return kinds.some((kind) => !SAYS_NOTHING_OF_ITS_AIM.has(kind) && aims.includes(kind));
}

/**
 * True when a call whose effect the check cannot read (a click, a script, a plugin) may be what
 * did one of these kinds of thing. Then nobody can say that it was not done.
 *
 * After a call for exactly this failed or was declined, "cannot tell" is not enough: only a later
 * call that may be a second try at it counts, one that names the kind or the same target. The
 * same holds where a thing is never done by the way.
 */
export function unreadEffectMayBack(
  receipts: readonly VerifiedToolReceipt[],
  kinds: readonly ReceiptActionKind[],
  targets: readonly string[] = [],
): boolean {
  const failedAt = receipts.findLastIndex(
    (receipt) => receipt.dryRun !== true && !worked(receipt) && aimedAt(receipt, kinds),
  );
  const unread = receipts
    .slice(failedAt + 1)
    .filter((receipt) => worked(receipt) && inferReceiptActionKinds(receipt).includes("unknown"));
  if (failedAt < 0 && !kinds.every((kind) => NEVER_BY_THE_WAY.has(kind))) return unread.length > 0;
  const wanted = targets.map((target) => normalizeTargetToken(target)).filter((target) => target.length > 2);
  return unread.some(
    (receipt) =>
      aimedAt(receipt, kinds) ||
      wanted.some((target) => (receipt.targets ?? []).some((touched) => touched.includes(target))),
  );
}

/** The states a failed call was meant to bring about which none of these later calls was made for. */
function statesLeftOpen(failed: VerifiedToolReceipt, later: readonly VerifiedToolReceipt[]): string[] {
  return (failed.meantStates ?? []).filter(
    (state) =>
      !later.some((receipt) => {
        const meant = receipt.meantStates ?? [];
        // One that does not say what it sets may be the second try.
        return aimedAt(receipt, inferReceiptActionKinds(failed)) &&
          (meant.length === 0 || meant.some((other) => sameThing(state, other)));
      }),
  );
}

export interface UnsettledFailure {
  readonly receipt: VerifiedToolReceipt;
  /** What it was to bring about and nothing has since; empty when the call does not say. */
  readonly states: readonly string[];
  /** True when she has looked since: how things are she knows then, and still did not do it. */
  readonly lookedSince: boolean;
}

/**
 * The calls meant to change something that failed or were declined, where nothing since has done
 * it or may have done it another way.
 */
export function unsettledFailures(receipts: readonly VerifiedToolReceipt[]): UnsettledFailure[] {
  return receipts.flatMap((failed, index) => {
    if (failed.dryRun === true || worked(failed)) return [];
    const kinds = inferReceiptActionKinds(failed);
    const after = receipts.slice(index + 1);
    const states = statesLeftOpen(failed, after);
    const triedAgain = after.some((later) =>
      aimedAt(later, kinds)
        ? states.length === 0
        : worked(later) &&
          later.tool === failed.tool &&
          !kinds.includes("command") &&
          inferReceiptActionKinds(later).some((effect) => effect !== "read_only" && kinds.includes(effect)),
    );
    const lookedSince = after.some((later) => {
      if (!worked(later) || later.tool !== failed.tool) return false;
      const effects = inferReceiptActionKinds(later);
      if (!kinds.includes("command")) return effects.includes("read_only");
      // Any command is the same tool, so a second look has to be at the same thing.
      return (
        effects.every((effect) => effect === "command") &&
        kinds.some((kind) => later.namedKinds?.includes(kind) === true && !SAYS_NOTHING_OF_ITS_AIM.has(kind))
      );
    });
    return triedAgain ? [] : [{ receipt: failed, states, lookedSince }];
  });
}

/** True when a call changed nothing: it read, or it was a command that only looks. */
export function onlyLooked(receipt: VerifiedToolReceipt): boolean {
  const kinds = inferReceiptActionKinds(receipt);
  return kinds.length > 0 && kinds.every((kind) => kind === "read_only" || kind === "file_read" || kind === "command");
}

export function matchClaimAgainstReceipts(
  allReceipts: readonly VerifiedToolReceipt[],
  claim: ExtractedCompletionClaim,
): { matched: boolean; unverifiedClaim?: ExtractedCompletionClaim } {
  const match = matchKnownEffects(allReceipts, claim);
  if (match.matched) return match;
  // A count is read off the call that did the work, so a wrong one stays wrong.
  const countRead =
    (claim.expectedCounts?.length ?? 0) > 0 &&
    allReceipts.some((r) => receiptMatchesClaimKindOnly(r, claim));
  return !countRead &&
    unreadEffectMayBack(allReceipts, [claim.kind, ...(claim.acceptableKinds ?? [])], claim.targets)
    ? { matched: true }
    : match;
}

const TAKES_OFF_ONE: ReadonlySet<string> = new Set(["reminders", "agenda"]);

/**
 * True when one of these calls was made for a state, or may have been as it does not say what it
 * sets. Once a call for just that state has failed, only one that says so will do.
 */
function stateIsBacked(
  state: string,
  matching: readonly VerifiedToolReceipt[],
  all: readonly VerifiedToolReceipt[],
): boolean {
  const meantFor = (receipt: VerifiedToolReceipt): boolean =>
    receipt.meantStates?.some((meant) => backsState(meant, state)) === true;
  return (
    matching.some(meantFor) ||
    (matching.some((receipt) => (receipt.meantStates ?? []).length === 0) &&
      !all.some((receipt) => receipt.dryRun !== true && !worked(receipt) && meantFor(receipt)))
  );
}

function matchKnownEffects(
  allReceipts: readonly VerifiedToolReceipt[],
  claim: ExtractedCompletionClaim,
): { matched: boolean; unverifiedClaim?: ExtractedCompletionClaim } {
  const kindMatched = allReceipts.filter((r) => receiptMatchesClaimKindOnly(r, claim));
  if (kindMatched.length === 0) {
    return { matched: false, unverifiedClaim: claim };
  }

  const unbacked = (claim.states ?? []).filter((state) => !stateIsBacked(state, kindMatched, allReceipts));
  if (unbacked.length > 0) return { matched: false, unverifiedClaim: { ...claim, states: unbacked } };

  let matching: VerifiedToolReceipt[];

  // Multi-target `.every()` coverage across ALL target-bearing claim kinds (services, files, notes,
  // and recipients): EVERY single claimed target MUST be backed by a kind-compatible verified receipt
  // (either one multi-target receipt or multiple separate receipts), reporting exact unverified targets!
  if (
    claim.targets.length > 0 &&
    (isFileClaimKind(claim.kind) || claim.kind === "note_save" || claim.kind === "note_delete")
  ) {
    const unverifiedTargets: string[] = [];
    const covering = new Set<VerifiedToolReceipt>();
    const allCovered = claim.targets.every((target) => {
      const hits = kindMatched.filter((r) =>
        receiptMatchesFileTargets(r, [target], claim.directories ?? []),
      );
      if (hits.length === 0) {
        unverifiedTargets.push(target);
        return false;
      }
      for (const hit of hits) covering.add(hit);
      return true;
    });
    if (!allCovered) {
      // Collect every unverified target (since `.every()` short-circuits on the first miss).
      const allMissing = claim.targets.filter(
        (target) =>
          !kindMatched.some((r) => receiptMatchesFileTargets(r, [target], claim.directories ?? [])),
      );
      return {
        matched: false,
        unverifiedClaim: {
          ...claim,
          targets: allMissing.length > 0 ? allMissing : unverifiedTargets,
        },
      };
    }
    matching = [...covering];
  } else if (claim.targets.length > 0 && claim.kind === "git_branch_switch") {
    const covering = new Set<VerifiedToolReceipt>();
    const allCovered = claim.targets.every((branch) => {
      const hits = kindMatched.filter((r) => receiptMatchesClaimBase(r, { ...claim, targets: [branch] }));
      if (hits.length === 0) return false;
      for (const hit of hits) covering.add(hit);
      return true;
    });
    if (!allCovered) {
      const allMissing = claim.targets.filter(
        (branch) => !kindMatched.some((r) => receiptMatchesClaimBase(r, { ...claim, targets: [branch] })),
      );
      return { matched: false, unverifiedClaim: { ...claim, targets: allMissing } };
    }
    matching = [...covering];
  } else if (claim.targets.length > 0 && isServiceClaimKind(claim.kind)) {
    const covering = new Set<VerifiedToolReceipt>();
    const allCovered = claim.targets.every((target) => {
      const hits = kindMatched.filter((r) => receiptMatchesServiceTargets(r, [target]));
      if (hits.length === 0) return false;
      for (const hit of hits) covering.add(hit);
      return true;
    });
    if (!allCovered) {
      const allMissing = claim.targets.filter(
        (target) => !kindMatched.some((r) => receiptMatchesServiceTargets(r, [target])),
      );
      return {
        matched: false,
        unverifiedClaim: { ...claim, targets: allMissing },
      };
    }
    matching = [...covering];
  } else if (claim.kind === "message_send" && (claim.recipients?.length ?? 0) > 0) {
    const recipients = claim.recipients ?? [];
    const covering = new Set<VerifiedToolReceipt>();
    const allCovered = recipients.every((recipient) => {
      const hits = kindMatched.filter((r) => receiptMatchesRecipients(r, [recipient]));
      if (hits.length === 0) return false;
      for (const hit of hits) covering.add(hit);
      return true;
    });
    if (!allCovered) {
      const allMissing = recipients.filter(
        (recipient) => !kindMatched.some((r) => receiptMatchesRecipients(r, [recipient])),
      );
      return {
        matched: false,
        unverifiedClaim: { ...claim, recipients: allMissing },
      };
    }
    matching = [...covering];
  } else {
    matching = kindMatched.filter((r) => receiptMatchesClaimBase(r, claim));
  }

  if (matching.length === 0) {
    return { matched: false, unverifiedClaim: claim };
  }
  // A connector may clear several reminders in one call; her own tools take off one each.
  const oneEach = claim.kind !== "reminder_cancel" || kindMatched.every((r) => TAKES_OFF_ONE.has(r.tool));
  if (oneEach && typeof claim.minReceiptCount === "number" && claim.minReceiptCount > 1) {
    // When a claim names a subset of targets alongside a plural quantifier (e.g.
    // "I saved both files, including notes.md"), verify BOTH that every named target is
    // covered (already checked above) AND that total distinct kind/directory-compatible
    // verified entities meet `minReceiptCount`!
    const cardinalityPool =
      isFileClaimKind(claim.kind) || claim.kind === "note_save" || claim.kind === "note_delete"
        ? (claim.directories?.length ?? 0) > 0
          ? kindMatched.filter((r) => receiptMatchesFileTargets(r, [], claim.directories ?? []))
          : kindMatched
        : kindMatched;
    const distinctCount = countDistinctVerifiedEntities(cardinalityPool, claim.kind);
    if (distinctCount < claim.minReceiptCount) {
      // Named targets were already verified above; report cardinality shortfall without
      // falsely denying the already-verified target(s).
      const cardinalityUnverified: ExtractedCompletionClaim = {
        ...claim,
        targets: [],
        ...(claim.recipients ? { recipients: [] } : {}),
      };
      return { matched: false, unverifiedClaim: cardinalityUnverified };
    }
  }
  const expectedCounts = claim.expectedCounts;
  if (!expectedCounts || expectedCounts.length === 0) return { matched: true };

  for (const exp of expectedCounts) {
    const values: number[] = [];
    for (const r of matching) {
      const rc = inferReceiptCounts(r);
      let v = rc[exp.metric];
      if (v === undefined && exp.metric === "filesCreated") v = rc.filesWritten;
      if (v === undefined && exp.metric === "filesWritten") v = rc.filesCreated;
      if (v === undefined && exp.metric === "testsRun") {
        if (typeof rc.testsPassed === "number" || typeof rc.testsFailed === "number") {
          v = (rc.testsPassed ?? 0) + (rc.testsFailed ?? 0);
        }
      }
      if (typeof v === "number" && Number.isFinite(v)) {
        values.push(v);
      }
    }
    // Fail-closed: if the claim states an exact quantity and no receipt verified that count, reject!
    if (values.length === 0) {
      return {
        matched: false,
        unverifiedClaim: { ...claim, targets: [], ...(claim.recipients ? { recipients: [] } : {}) },
      };
    }
    const singleMatches = values.some((v) => v === exp.value);
    const allowAggregateSum =
      exp.metric === "filesDeleted" ||
      exp.metric === "filesCreated" ||
      exp.metric === "filesWritten" ||
      exp.metric === "filesRead" ||
      values.length > 1;
    const sumMatches = allowAggregateSum && values.reduce((acc, v) => acc + v, 0) === exp.value;
    if (!singleMatches && !sumMatches) {
      return {
        matched: false,
        unverifiedClaim: { ...claim, targets: [], ...(claim.recipients ? { recipients: [] } : {}) },
      };
    }
  }
  return { matched: true };
}

export function formatClaimLabel(claim: ExtractedCompletionClaim): string {
  const base = claim.kind.replace(/_/g, " ");
  const details: string[] = [];
  if (claim.targets.length > 0) {
    details.push(...new Set(claim.targets));
  }
  if (claim.directories && claim.directories.length > 0) {
    details.push(...claim.directories.map((d) => `in ${d}`));
  }
  if (claim.recipients && claim.recipients.length > 0) {
    details.push(...claim.recipients.map((r) => `to ${r}`));
  }
  if (claim.expectedCounts && claim.expectedCounts.length > 0) {
    details.push(...claim.expectedCounts.map((c) => `${c.metric}=${c.value}`));
  }
  if (typeof claim.minReceiptCount === "number" && claim.minReceiptCount > 1) {
    const alreadyCounted = claim.expectedCounts?.some((c) => c.value === claim.minReceiptCount);
    if (!alreadyCounted) {
      details.push(`minCount=${claim.minReceiptCount}`);
    }
  }
  if (details.length === 0) return base;
  return `${base} (${details.join(", ")})`;
}

export const GUARD_LINES: Record<LanguageCode, GuardLines> = {
  en: {
    failed: (failures) => `That did not succeed — the tool check reported a failure (${failures}).`,
    dryRunOnly: "Nothing was actually changed — that ran in dry-run simulation mode only.",
    unmatched: (claimed, executed) =>
      `I cannot confirm that completion (${claimed}) — no verified execution receipt matched it (executed: ${executed}).`,
    noReceipt: "I cannot confirm that action was completed — no matching tool was executed.",
    unverifiedFact: "I cannot verify that detail against the evidence available in this turn.",
  },
  ja: {
    failed: (failures) =>
      `それは成功しませんでした。ツールの確認で失敗が報告されています（${failures}）。`,
    dryRunOnly:
      "実際には何も変更されていません。ドライラン（シミュレーション）モードで実行されただけです。",
    unmatched: (claimed, executed) =>
      `その操作（${claimed}）が完了したとは確認できません。一致する確認済みの実行記録がありません（実行済み: ${executed}）。`,
    noReceipt: "その操作が完了したとは確認できません。対応するツールは実行されていません。",
    unverifiedFact: "このターンで確認できる根拠と一致しないため、その詳細を断定できません。",
  },
  zh: {
    failed: (failures) => `操作没有成功——工具检查报告了失败（${failures}）。`,
    dryRunOnly: "实际上没有做任何更改——这只是在模拟运行（dry-run）模式下执行的。",
    unmatched: (claimed, executed) =>
      `我无法确认这项操作（${claimed}）已完成——没有与之匹配的已验证执行记录（已执行：${executed}）。`,
    noReceipt: "我无法确认该操作已完成——没有执行相应的工具。",
    unverifiedFact: "我无法根据本轮可用的核实信息确认这一细节。",
  },
};
