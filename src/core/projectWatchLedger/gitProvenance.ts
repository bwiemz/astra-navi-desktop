import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { MAX_BRANCH_CHARS, scrubCommitSha, scrubText } from "./sanitizeAndPersist.ts";
import type { BuildBranchProvenance } from "./types.ts";

const VALID_GIT_BRANCH_TOKEN_RE = /^[A-Za-z0-9._/@+-]{1,120}$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const SHORT_OR_FULL_SHA_RE = /^[0-9a-f]{7,40}$/i;
const ZERO_SHA = "0".repeat(40);
const MAX_REFLOG_TAIL_BYTES = 256 * 1024;
const MAX_PACKED_REFS_BYTES = 512 * 1024;

interface ParsedGitReflogEntry {
  oldSha: string;
  newSha: string;
  timestampSec: number;
  message: string;
  checkoutFrom?: string;
  checkoutTo?: string;
}

function resolveGitDirSync(projectDir: string): string | null {
  try {
    const gitEntry = join(projectDir, ".git");
    if (!existsSync(gitEntry)) return null;
    try {
      const maybeFile = readFileSync(gitEntry, "utf8").slice(0, 1024).trim();
      const m = /^gitdir:\s*(.+)$/i.exec(maybeFile);
      if (m?.[1]) {
        return resolve(projectDir, m[1].trim());
      }
    } catch {
      // Directory `.git` throws EISDIR on readFileSync; use `gitEntry` directly.
    }
    return gitEntry;
  } catch {
    return null;
  }
}

function commitShaMatches(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const na = a.trim().toLowerCase();
  const nb = b.trim().toLowerCase();
  if (!SHORT_OR_FULL_SHA_RE.test(na) || !SHORT_OR_FULL_SHA_RE.test(nb)) return false;
  if (na === ZERO_SHA || nb === ZERO_SHA) return false;
  return na === nb || na.startsWith(nb) || nb.startsWith(na);
}

function readPackedRefShaSync(gitDir: string, fullRef: string): string | undefined {
  try {
    const packedPath = join(gitDir, "packed-refs");
    if (!existsSync(packedPath)) return undefined;
    const raw = readFileSync(packedPath, "utf8").slice(0, MAX_PACKED_REFS_BYTES);
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("^")) continue;
      const spaceIdx = trimmed.indexOf(" ");
      if (spaceIdx < 7) continue;
      const sha = trimmed.slice(0, spaceIdx);
      const refName = trimmed.slice(spaceIdx + 1).trim();
      if (refName === fullRef && SHORT_OR_FULL_SHA_RE.test(sha)) {
        return sha.slice(0, 40).toLowerCase();
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function parseGitHeadReflogSync(gitDir: string): ParsedGitReflogEntry[] {
  try {
    const reflogPath = join(gitDir, "logs", "HEAD");
    if (!existsSync(reflogPath)) return [];
    const raw = readFileSync(reflogPath, "utf8");
    const bounded = raw.length > MAX_REFLOG_TAIL_BYTES ? raw.slice(-MAX_REFLOG_TAIL_BYTES) : raw;
    const entries: ParsedGitReflogEntry[] = [];
    for (const line of bounded.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const tabIdx = line.indexOf("\t");
      if (tabIdx < 0) continue;
      const meta = line.slice(0, tabIdx).trim();
      const message = line.slice(tabIdx + 1).trim();
      const metaMatch = /^([0-9a-f]{40})\s+([0-9a-f]{40})\s+.+?\s+(\d{9,12})\s+[+-]\d{4}$/i.exec(
        meta,
      );
      if (!metaMatch?.[1] || !metaMatch[2] || !metaMatch[3]) continue;
      const timestampSec = Number.parseInt(metaMatch[3], 10);
      if (!Number.isFinite(timestampSec)) continue;
      const checkoutMatch = /^checkout:\s+moving\s+from\s+(\S+)\s+to\s+(\S+)/i.exec(message);
      const checkoutFrom = checkoutMatch?.[1]?.replace(/^refs\/heads\//i, "");
      const checkoutTo = checkoutMatch?.[2]?.replace(/^refs\/heads\//i, "");
      entries.push({
        oldSha: metaMatch[1].toLowerCase(),
        newSha: metaMatch[2].toLowerCase(),
        timestampSec,
        message,
        ...(checkoutFrom ? { checkoutFrom } : {}),
        ...(checkoutTo ? { checkoutTo } : {}),
      });
    }
    return entries;
  } catch {
    return [];
  }
}

export function readGitHeadContextSyncImpl(projectDir: string): {
  branch?: string;
  commitSha?: string;
  checkoutTimestampMs?: number;
  previousBranch?: string;
  previousCommitSha?: string;
} {
  try {
    const gitDir = resolveGitDirSync(projectDir);
    if (!gitDir) return {};
    const headFile = join(gitDir, "HEAD");
    if (!existsSync(headFile)) return {};
    const headMtimeMs = (() => {
      try {
        const m = statSync(headFile).mtimeMs;
        return Number.isFinite(m) && m > 0 ? Math.trunc(m) : 0;
      } catch {
        return 0;
      }
    })();
    const head = readFileSync(headFile, "utf8").slice(0, 512).trim();

    const reflog = parseGitHeadReflogSync(gitDir);
    const checkouts = reflog.filter((e) => e.checkoutFrom && e.checkoutTo);
    const latestCheckout = checkouts.length > 0 ? checkouts[checkouts.length - 1] : undefined;
    const reflogCheckoutMs = latestCheckout ? latestCheckout.timestampSec * 1000 : 0;
    const checkoutTimestampMs =
      headMtimeMs > 0 && latestCheckout && Math.floor(headMtimeMs / 1000) === latestCheckout.timestampSec
        ? headMtimeMs
        : Math.max(headMtimeMs, reflogCheckoutMs) || undefined;
    const previousBranch =
      latestCheckout?.checkoutFrom &&
      !FULL_SHA_RE.test(latestCheckout.checkoutFrom) &&
      VALID_GIT_BRANCH_TOKEN_RE.test(latestCheckout.checkoutFrom)
        ? scrubText(latestCheckout.checkoutFrom, MAX_BRANCH_CHARS)
        : undefined;
    const previousCommitSha =
      latestCheckout?.oldSha && latestCheckout.oldSha !== ZERO_SHA
        ? latestCheckout.oldSha
        : undefined;

    const refMatch = /^ref:\s*(refs\/heads\/(.+))$/i.exec(head);
    if (refMatch?.[1] && refMatch[2]) {
      const branch = scrubText(refMatch[2], MAX_BRANCH_CHARS);
      let commitSha: string | undefined;
      const commonGitDir = (() => {
        try {
          const commonFile = join(gitDir, "commondir");
          if (!existsSync(commonFile)) return gitDir;
          const rel = readFileSync(commonFile, "utf8").slice(0, 512).trim();
          return rel ? resolve(gitDir, rel) : gitDir;
        } catch {
          return gitDir;
        }
      })();
      const refPath = join(gitDir, refMatch[1]);
      const commonRefPath = join(commonGitDir, refMatch[1]);
      const resolvedRefPath = existsSync(refPath)
        ? refPath
        : existsSync(commonRefPath)
          ? commonRefPath
          : null;
      if (resolvedRefPath) {
        const shaRaw = readFileSync(resolvedRefPath, "utf8").slice(0, 128).trim();
        if (/^[0-9a-f]{7,40}$/i.test(shaRaw)) {
          commitSha = shaRaw.slice(0, 40).toLowerCase();
        }
      } else {
        commitSha =
          readPackedRefShaSync(gitDir, refMatch[1]) ??
          (commonGitDir !== gitDir ? readPackedRefShaSync(commonGitDir, refMatch[1]) : undefined);
      }
      return {
        ...(branch ? { branch } : {}),
        ...(commitSha ? { commitSha } : {}),
        ...(checkoutTimestampMs !== undefined ? { checkoutTimestampMs } : {}),
        ...(previousBranch ? { previousBranch } : {}),
        ...(previousCommitSha ? { previousCommitSha } : {}),
      };
    }
    if (/^[0-9a-f]{7,40}$/i.test(head)) {
      return {
        branch: "detached",
        commitSha: head.slice(0, 40).toLowerCase(),
        ...(checkoutTimestampMs !== undefined ? { checkoutTimestampMs } : {}),
        ...(previousBranch ? { previousBranch } : {}),
        ...(previousCommitSha ? { previousCommitSha } : {}),
      };
    }
    return {};
  } catch {
    return {};
  }
}

export function extractBuildLogBranchMetadataImpl(logText?: string): {
  branch?: string;
  commitSha?: string;
} {
  if (!logText || !logText.trim()) return {};
  const lines = logText.split(/\r?\n/);
  // Inspect leading header lines and trailing segment lines cleanly without scanning megabytes.
  const sampled =
    lines.length <= 200 ? lines : [...lines.slice(0, 80), ...lines.slice(-120)];
  let branch: string | undefined;
  let commitSha: string | undefined;
  for (const raw of sampled) {
    const line = raw
      .replace(/^\s*\[\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2}:\d{3}\]\[\s*\d+\]/, "")
      .replace(/^\s*Log[A-Za-z0-9_]+:\s*(?:(?:Display|Warning|Error|Verbose):\s*)?/, "")
      .trim();
    if (!line) continue;
    const branchMatch =
      /^(?:(?:Git|SCM|Source|Build)\s+)?Branch\s*[:=]\s*["']?([A-Za-z0-9._/@+-]{1,120})["']?(?:\s|$)/i.exec(
        line,
      ) ??
      /\b(?:GitBranch|git_branch)\s*[:=]\s*["']?([A-Za-z0-9._/@+-]{1,120})["']?/i.exec(line) ??
      /\[branch=([A-Za-z0-9._/@+-]{1,120})\]/i.exec(line);
    if (branchMatch?.[1]) {
      const candidate = branchMatch[1].replace(/^refs\/heads\//i, "").trim();
      if (candidate && VALID_GIT_BRANCH_TOKEN_RE.test(candidate)) {
        branch = scrubText(candidate, MAX_BRANCH_CHARS);
      }
    }
    const shaMatch =
      /^(?:(?:Git|SCM)\s+)?(?:Commit|CommitSha|Revision)\s*[:=]\s*["']?([0-9a-f]{7,40})["']?(?:\s|$)/i.exec(
        line,
      ) ?? /\b(?:GitCommit|git_commit|commit_sha)\s*[:=]\s*["']?([0-9a-f]{7,40})["']?/i.exec(line);
    if (shaMatch?.[1]) {
      commitSha = shaMatch[1].toLowerCase();
    }
  }
  return {
    ...(branch ? { branch } : {}),
    ...(commitSha ? { commitSha } : {}),
  };
}

export function resolveBuildLogBranchProvenanceImpl(input: {
  projectDir: string;
  logText?: string;
  logTimestampMs: number;
  explicitBranch?: string;
  explicitCommitSha?: string;
  branchCheckoutTimestampMs?: number;
  provenPostCheckout?: boolean;
}): BuildBranchProvenance {
  const gitHead = readGitHeadContextSyncImpl(input.projectDir);
  const currentHeadBranch = gitHead.branch ?? null;
  const currentHeadCommitSha = gitHead.commitSha ?? null;

  const explicitBranch = input.explicitBranch?.trim()
    ? scrubText(input.explicitBranch, MAX_BRANCH_CHARS)
    : null;
  const explicitCommitSha = input.explicitCommitSha?.trim()
    ? scrubCommitSha(input.explicitCommitSha)
    : null;
  if (explicitBranch) {
    const mismatchedWithHead = Boolean(currentHeadBranch && explicitBranch !== currentHeadBranch);
    return {
      branch: explicitBranch,
      commitSha: explicitCommitSha ?? (mismatchedWithHead ? null : currentHeadCommitSha),
      currentHeadBranch,
      currentHeadCommitSha,
      branchAttribution: "explicit",
      mismatchedWithHead,
      ...(gitHead.checkoutTimestampMs !== undefined
        ? { checkoutTimestampMs: gitHead.checkoutTimestampMs }
        : {}),
      ...(gitHead.previousBranch ? { previousBranch: gitHead.previousBranch } : {}),
      ...(mismatchedWithHead
        ? {
            reason: `Build log explicitly attributed to branch "${explicitBranch}" while current HEAD is "${currentHeadBranch}".`,
          }
        : {}),
    };
  }

  // 1. Build log metadata / header (explicit branch always wins over timestamp ambiguity)
  const logMeta = extractBuildLogBranchMetadataImpl(input.logText);
  if (logMeta.branch) {
    const mismatchedWithHead = Boolean(currentHeadBranch && logMeta.branch !== currentHeadBranch);
    return {
      branch: logMeta.branch,
      commitSha:
        explicitCommitSha ??
        logMeta.commitSha ??
        (mismatchedWithHead ? null : currentHeadCommitSha),
      currentHeadBranch,
      currentHeadCommitSha,
      branchAttribution: "log_metadata",
      mismatchedWithHead,
      ...(gitHead.checkoutTimestampMs !== undefined
        ? { checkoutTimestampMs: gitHead.checkoutTimestampMs }
        : {}),
      ...(gitHead.previousBranch ? { previousBranch: gitHead.previousBranch } : {}),
      ...(mismatchedWithHead
        ? {
            reason: `Build log metadata attributes failure to branch "${logMeta.branch}" (not current HEAD "${currentHeadBranch}").`,
          }
        : {}),
    };
  }

  const callerCheckoutMs =
    input.branchCheckoutTimestampMs !== undefined &&
    Number.isFinite(input.branchCheckoutTimestampMs) &&
    input.branchCheckoutTimestampMs > 0
      ? Math.trunc(input.branchCheckoutTimestampMs)
      : 0;
  const logMs = Math.trunc(input.logTimestampMs);
  const gitDir = resolveGitDirSync(input.projectDir);

  if (!gitDir || !currentHeadBranch) {
    if (callerCheckoutMs > 0 && logMs <= callerCheckoutMs && input.provenPostCheckout !== true) {
      return {
        branch: null,
        commitSha: explicitCommitSha ?? logMeta.commitSha ?? null,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: "historical_mismatch",
        mismatchedWithHead: true,
        checkoutTimestampMs: callerCheckoutMs,
        reason: `Build log timestamp (${logMs}) is not strictly newer than recorded branch checkout timestamp (${callerCheckoutMs}).`,
      };
    }
    return {
      branch: null,
      commitSha: explicitCommitSha ?? logMeta.commitSha ?? null,
      currentHeadBranch,
      currentHeadCommitSha,
      branchAttribution: "unknown",
      mismatchedWithHead: false,
      ...(callerCheckoutMs > 0 ? { checkoutTimestampMs: callerCheckoutMs } : {}),
      reason: "No git repository HEAD metadata found for this build log.",
    };
  }

  const headMtimeMs = (() => {
    try {
      const m = statSync(join(gitDir, "HEAD")).mtimeMs;
      return Number.isFinite(m) && m > 0 ? Math.trunc(m) : 0;
    } catch {
      return 0;
    }
  })();

  const reflog = parseGitHeadReflogSync(gitDir);
  const checkouts = reflog.filter((e) => e.checkoutFrom && e.checkoutTo);
  const latestCheckout = checkouts.length > 0 ? checkouts[checkouts.length - 1] : undefined;
  const latestReflogCheckoutMs = latestCheckout ? latestCheckout.timestampSec * 1000 : 0;
  const gitCheckoutMs =
    headMtimeMs > 0 && latestCheckout && Math.floor(headMtimeMs / 1000) === latestCheckout.timestampSec
      ? headMtimeMs
      : Math.max(headMtimeMs, latestReflogCheckoutMs);
  const knownCheckoutMs = Math.max(gitCheckoutMs, callerCheckoutMs);
  const cleanPrevBranch =
    latestCheckout?.checkoutFrom &&
    !FULL_SHA_RE.test(latestCheckout.checkoutFrom) &&
    VALID_GIT_BRANCH_TOKEN_RE.test(latestCheckout.checkoutFrom)
      ? scrubText(latestCheckout.checkoutFrom, MAX_BRANCH_CHARS)
      : null;

  // 1b. Commit SHA provenance binding: if the log explicitly carries a commit SHA that UNIQUELY
  //     proves the new HEAD commit (and does NOT match the pre-checkout commit), accept even on
  //     an identical timestamp; if it matches the pre-checkout commit, reject immediately!
  const logSha = explicitCommitSha ?? logMeta.commitSha ?? null;
  if (logSha && currentHeadCommitSha) {
    const matchesCurrentHeadSha = commitShaMatches(logSha, currentHeadCommitSha);
    const matchesOldCheckoutSha = Boolean(
      latestCheckout?.oldSha &&
        latestCheckout.oldSha !== ZERO_SHA &&
        commitShaMatches(logSha, latestCheckout.oldSha),
    );
    if (matchesCurrentHeadSha && !matchesOldCheckoutSha) {
      return {
        branch: currentHeadBranch,
        commitSha: currentHeadCommitSha,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: explicitCommitSha ? "explicit" : "log_metadata",
        mismatchedWithHead: false,
        ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
        ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
      };
    }
    if (!matchesCurrentHeadSha && matchesOldCheckoutSha) {
      const prevMismatch = Boolean(!cleanPrevBranch || cleanPrevBranch !== currentHeadBranch);
      return {
        branch: cleanPrevBranch,
        commitSha: latestCheckout?.oldSha ?? logSha,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: cleanPrevBranch ? "git_reflog" : "historical_mismatch",
        mismatchedWithHead: prevMismatch,
        ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
        ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
        reason: cleanPrevBranch
          ? `Build log commit SHA (${logSha}) matches pre-checkout branch "${cleanPrevBranch}" (not current HEAD "${currentHeadBranch}").`
          : `Build log commit SHA (${logSha}) matches pre-checkout commit and is not attributed to "${currentHeadBranch}".`,
      };
    }
  }

  // 2. Strict causality (`<=` rejects tie!) across `.git/logs/HEAD`, `.git/HEAD` mtime,
  //    and ledger `branchCheckoutTimestampMs`.
  const logSec = Math.floor(logMs / 1000);
  const headAtOrAfterLog = headMtimeMs > 0 && headMtimeMs >= logMs;
  const callerCheckoutAtOrAfterLog = callerCheckoutMs > 0 && callerCheckoutMs >= logMs;

  if (input.provenPostCheckout === true) {
    if (latestCheckout?.checkoutTo && latestCheckout.checkoutTo !== currentHeadBranch) {
      return {
        branch: null,
        commitSha: logSha,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: "historical_mismatch",
        mismatchedWithHead: true,
        ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
        ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
        reason: `Current HEAD "${currentHeadBranch}" does not match latest reflog checkout "${latestCheckout.checkoutTo}".`,
      };
    }
    return {
      branch: currentHeadBranch,
      commitSha: logSha ?? currentHeadCommitSha,
      currentHeadBranch,
      currentHeadCommitSha,
      branchAttribution: "current_head",
      mismatchedWithHead: false,
      ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
      ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
    };
  }

  if (checkouts.length > 0) {
    const sameSecCheckouts = checkouts.filter((e) => e.timestampSec === logSec);
    const strictlyAfterCheckouts = checkouts.filter((e) => e.timestampSec > logSec);
    const latestSameSecProvenAfter =
      latestCheckout !== undefined &&
      headMtimeMs > 0 &&
      Math.floor(headMtimeMs / 1000) >= latestCheckout.timestampSec &&
      logMs > headMtimeMs &&
      !callerCheckoutAtOrAfterLog;

    if (
      strictlyAfterCheckouts.length === 0 &&
      sameSecCheckouts.length > 1 &&
      !latestSameSecProvenAfter
    ) {
      return {
        branch: null,
        commitSha: logSha,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: "historical_mismatch",
        mismatchedWithHead: true,
        ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
        ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
        reason: `Multiple git checkouts occurred within the same second as this build log before or at active HEAD "${currentHeadBranch}"; original branch cannot be uniquely determined.`,
      };
    }

    let firstCheckoutAtOrAfterLog: ParsedGitReflogEntry | null = null;
    for (let i = 0; i < checkouts.length; i += 1) {
      const entry = checkouts[i];
      if (!entry) continue;
      const isLast = i === checkouts.length - 1;
      const strictlyAfterSec = entry.timestampSec > logSec;
      const sameSecProvenStrictlyAfter =
        isLast &&
        entry.timestampSec === logSec &&
        headMtimeMs > 0 &&
        Math.floor(headMtimeMs / 1000) >= entry.timestampSec &&
        logMs > headMtimeMs &&
        !callerCheckoutAtOrAfterLog;
      const sameSecNotProvenAfter = entry.timestampSec === logSec && !sameSecProvenStrictlyAfter;
      if (strictlyAfterSec || sameSecNotProvenAfter) {
        firstCheckoutAtOrAfterLog = entry;
        break;
      }
    }

    if (firstCheckoutAtOrAfterLog) {
      const fromBranch = firstCheckoutAtOrAfterLog.checkoutFrom ?? "";
      const historicalSha =
        firstCheckoutAtOrAfterLog.oldSha && firstCheckoutAtOrAfterLog.oldSha !== ZERO_SHA
          ? firstCheckoutAtOrAfterLog.oldSha
          : null;
      if (
        fromBranch &&
        !FULL_SHA_RE.test(fromBranch) &&
        VALID_GIT_BRANCH_TOKEN_RE.test(fromBranch)
      ) {
        const cleanFrom = scrubText(fromBranch, MAX_BRANCH_CHARS);
        const mismatchedWithHead = cleanFrom !== currentHeadBranch;
        return {
          branch: cleanFrom,
          commitSha: logSha ?? historicalSha,
          currentHeadBranch,
          currentHeadCommitSha,
          branchAttribution: "git_reflog",
          mismatchedWithHead,
          ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
          previousBranch: cleanFrom,
          ...(mismatchedWithHead
            ? {
                reason: `Build log timestamp (${logMs}) predates or ties git checkout to "${currentHeadBranch}"; reflog attributes it to branch "${cleanFrom}".`,
              }
            : {}),
        };
      }
      return {
        branch: null,
        commitSha: logSha ?? historicalSha,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: "historical_mismatch",
        mismatchedWithHead: true,
        ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
        reason: `Build log timestamp (${logMs}) predates or ties git checkout to "${currentHeadBranch}" and original branch could not be determined.`,
      };
    }

    if (latestCheckout?.checkoutTo && latestCheckout.checkoutTo !== currentHeadBranch) {
      return {
        branch: null,
        commitSha: logSha,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: "historical_mismatch",
        mismatchedWithHead: true,
        ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
        ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
        reason: `Current HEAD "${currentHeadBranch}" does not match latest reflog checkout "${latestCheckout.checkoutTo}".`,
      };
    }

    // Even when reflog checkouts precede logSec, if `.git/HEAD` or the ledger recorded a branch
    // switch at or after `logMs`, refuse to attribute the log to `currentHeadBranch`!
    if (headAtOrAfterLog || callerCheckoutAtOrAfterLog) {
      return {
        branch: null,
        commitSha: logSha,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: "historical_mismatch",
        mismatchedWithHead: true,
        ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
        ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
        reason: `Build log timestamp (${logMs}) is not strictly newer than active git HEAD / branch-switch timestamp (${knownCheckoutMs}) for "${currentHeadBranch}".`,
      };
    }

    return {
      branch: currentHeadBranch,
      commitSha: logSha ?? currentHeadCommitSha,
      currentHeadBranch,
      currentHeadCommitSha,
      branchAttribution: "current_head",
      mismatchedWithHead: false,
      ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
      ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
    };
  }

  // 3. No reflog checkout entries: if `.git/HEAD` or ledger branch switch occurred AT OR AFTER
  //    `logMs` (`<=` rejects exact timestamp ties!), fail closed and NEVER attribute to current HEAD!
  if (headAtOrAfterLog || callerCheckoutAtOrAfterLog) {
    return {
      branch: null,
      commitSha: logSha,
      currentHeadBranch,
      currentHeadCommitSha,
      branchAttribution: "historical_mismatch",
      mismatchedWithHead: true,
      ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
      reason: `Build log timestamp (${logMs}) is not strictly newer than active git HEAD update (${knownCheckoutMs}) for "${currentHeadBranch}"; original branch is unknown and not attributed to "${currentHeadBranch}".`,
    };
  }

  return {
    branch: currentHeadBranch,
    commitSha: logSha ?? currentHeadCommitSha,
    currentHeadBranch,
    currentHeadCommitSha,
    branchAttribution: "current_head",
    mismatchedWithHead: false,
    ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
  };
}
