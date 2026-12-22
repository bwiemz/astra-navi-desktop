import { dirname, join } from "node:path";
import { gitDirOfWorkTree } from "../gitRepoSafety.ts";
import {
  extractBuildLogBranchMetadata,
  readGitHeadContextSync,
  resolveBuildLogBranchProvenance,
} from "../projectWatchLedger.ts";
import { isFile, mtimeOf, readTail } from "./helpers.ts";
import type { ParsedCheckoutReflogEntry, ResolvedBuildBranch } from "./types.ts";

const MAX_REFLOG_TAIL_BYTES = 256 * 1024;
const ZERO_SHA = "0".repeat(40);
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const SHORT_OR_FULL_SHA_RE = /^[0-9a-f]{7,40}$/i;
const VALID_GIT_BRANCH_TOKEN_RE = /^[A-Za-z0-9._/@+-]{1,120}$/;

export async function findGitWorkTreeRoot(
  startDir: string,
): Promise<{ worktreeDir: string; gitDir: string } | null> {
  let dir = startDir;
  for (;;) {
    const gitDir = await gitDirOfWorkTree(dir);
    if (gitDir === null) return null;
    if (gitDir !== "none") return { worktreeDir: dir, gitDir };
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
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

function validCheckoutBranch(raw: string | undefined): string | null {
  if (!raw) return null;
  const clean = raw.replace(/^refs\/heads\//i, "").trim();
  if (!clean || FULL_SHA_RE.test(clean) || !VALID_GIT_BRANCH_TOKEN_RE.test(clean)) return null;
  return clean;
}

async function readGitCheckoutReflog(gitDir: string): Promise<ParsedCheckoutReflogEntry[]> {
  try {
    const raw = await readTail(join(gitDir, "logs", "HEAD"), MAX_REFLOG_TAIL_BYTES);
    const entries: ParsedCheckoutReflogEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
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
      if (!checkoutMatch?.[1] || !checkoutMatch[2]) continue;
      entries.push({
        oldSha: metaMatch[1].toLowerCase(),
        newSha: metaMatch[2].toLowerCase(),
        timestampSec,
        checkoutFrom: checkoutMatch[1].replace(/^refs\/heads\//i, ""),
        checkoutTo: checkoutMatch[2].replace(/^refs\/heads\//i, ""),
      });
    }
    return entries;
  } catch {
    return [];
  }
}

/**
 * Resolves honest branch provenance for a build log without blindly stamping current `.git/HEAD`
 * onto an offline/historical failure written before a branch switch:
 * (1) explicit caller/log metadata (`Branch:`, `GitBranch=`, `[branch=...]`),
 * (2) `.git/logs/HEAD` reflog timestamps compared against `logTimestampMs`,
 * (3) fail-closed `"historical_mismatch"` (`branch: "unknown"`) if HEAD switched after the log
 *     was written (or since the watch last ran) and the original branch cannot be verified.
 */
export async function resolveBuildBranchImpl(
  ctx: {
    readonly hasCustomReadBranch: boolean;
    readBranch(projectDir: string): Promise<string>;
    now(): number;
  },
  projectDir: string,
  logTimestampMs: number,
  options: {
    logText?: string;
    explicitBranch?: string;
    whileOff?: boolean;
    observedBranch?: string;
    observedHeadMtimeMs?: number;
  } = {},
): Promise<ResolvedBuildBranch> {
  const currentHead = await ctx.readBranch(projectDir);
  const repoRoot = await findGitWorkTreeRoot(projectDir);
  const headMtimeMs = repoRoot ? await mtimeOf(join(repoRoot.gitDir, "HEAD")) : null;

  if (options.explicitBranch && options.explicitBranch.trim() !== "") {
    const branch = options.explicitBranch.trim();
    return {
      branch,
      currentHead,
      branchAttribution: "explicit",
      mismatchedWithHead: currentHead !== "-" && branch !== currentHead,
      headMtimeMs,
    };
  }

  const logMeta = extractBuildLogBranchMetadata(options.logText);
  if (logMeta.branch) {
    return {
      branch: logMeta.branch,
      currentHead,
      branchAttribution: "log_metadata",
      mismatchedWithHead: currentHead !== "-" && logMeta.branch !== currentHead,
      headMtimeMs,
    };
  }

  if (!repoRoot) {
    if (ctx.hasCustomReadBranch && currentHead !== "-") {
      if (
        options.whileOff &&
        options.observedBranch &&
        options.observedBranch !== "-" &&
        currentHead !== options.observedBranch
      ) {
        return {
          branch: "unknown",
          currentHead,
          branchAttribution: "historical_mismatch",
          mismatchedWithHead: true,
          headMtimeMs: null,
        };
      }
      return {
        branch: currentHead,
        currentHead,
        branchAttribution: "current_head",
        mismatchedWithHead: false,
        headMtimeMs: null,
      };
    }
    return {
      branch: "-",
      currentHead: "-",
      branchAttribution: "unknown",
      mismatchedWithHead: false,
      headMtimeMs: null,
    };
  }

  const checkouts = await readGitCheckoutReflog(repoRoot.gitDir);
  const latestCheckout = checkouts.length > 0 ? checkouts[checkouts.length - 1] : undefined;

  // Explicit commit SHA provenance in the build log overrides timestamp ambiguity:
  // accept if it uniquely proves current HEAD (not the pre-checkout commit), reject if it
  // matches the pre-checkout commit.
  if (logMeta.commitSha) {
    const headCtx = readGitHeadContextSync(repoRoot.worktreeDir);
    const currentHeadSha = headCtx.commitSha ?? null;
    if (currentHeadSha) {
      const matchesCurrentSha = commitShaMatches(logMeta.commitSha, currentHeadSha);
      const matchesOldSha = Boolean(
        latestCheckout && commitShaMatches(logMeta.commitSha, latestCheckout.oldSha),
      );
      if (matchesCurrentSha && !matchesOldSha) {
        return {
          branch: currentHead,
          currentHead,
          branchAttribution: "log_metadata",
          mismatchedWithHead: false,
          headMtimeMs,
        };
      }
      if (!matchesCurrentSha && matchesOldSha) {
        const prevBranch = validCheckoutBranch(latestCheckout?.checkoutFrom);
        if (prevBranch) {
          return {
            branch: prevBranch,
            currentHead,
            branchAttribution: "git_reflog",
            mismatchedWithHead: currentHead !== "-" && prevBranch !== currentHead,
            headMtimeMs,
          };
        }
        return {
          branch: "unknown",
          currentHead,
          branchAttribution: "historical_mismatch",
          mismatchedWithHead: true,
          headMtimeMs,
        };
      }
    }
  }

  const prov = resolveBuildLogBranchProvenance({
    projectDir: repoRoot.worktreeDir,
    logText: options.logText,
    logTimestampMs,
  });
  const headMtimeInFutureOfClock = headMtimeMs !== null && headMtimeMs > ctx.now() + 5_000;
  const observedSwitched =
    options.observedBranch !== undefined &&
    options.observedBranch !== "-" &&
    currentHead !== "-" &&
    currentHead !== options.observedBranch;
  const headFileTouchedSinceWatch =
    options.observedHeadMtimeMs !== undefined &&
    headMtimeMs !== null &&
    Math.trunc(headMtimeMs) > Math.trunc(options.observedHeadMtimeMs);

  if (prov.branchAttribution === "log_metadata" && prov.branch) {
    return {
      branch: prov.branch,
      currentHead,
      branchAttribution: "log_metadata",
      mismatchedWithHead: currentHead !== "-" && prov.branch !== currentHead,
      headMtimeMs,
    };
  }

  if (prov.branchAttribution === "git_reflog" && prov.branch) {
    return {
      branch: prov.branch,
      currentHead,
      branchAttribution: "git_reflog",
      mismatchedWithHead: currentHead !== "-" && prov.branch !== currentHead,
      headMtimeMs,
    };
  }

  if (prov.branchAttribution === "historical_mismatch") {
    const fromReflog =
      prov.reason !== undefined && /\b(?:reflog|checkout|checkouts)\b/i.test(prov.reason);
    if (fromReflog || !headMtimeInFutureOfClock || observedSwitched || headFileTouchedSinceWatch) {
      return {
        branch: "unknown",
        currentHead,
        branchAttribution: "historical_mismatch",
        mismatchedWithHead: true,
        headMtimeMs,
      };
    }
    return {
      branch: currentHead,
      currentHead,
      branchAttribution: "current_head",
      mismatchedWithHead: false,
      headMtimeMs,
    };
  }

  if (prov.branchAttribution === "current_head") {
    // Strict `<=` causality guard on exact timestamp ties (`logTimestampMs === checkoutTimestampMs`
    // or `logTimestampMs === headMtimeMs`): never attribute a log written at or before a branch
    // switch to the newly checked-out branch unless explicit log provenance proved it above.
    const logMs = Math.trunc(logTimestampMs);
    const logSec = Math.floor(logMs / 1000);
    const headMs = headMtimeMs !== null ? Math.trunc(headMtimeMs) : null;
    if (checkouts.length > 0) {
      const sameSecCheckouts = checkouts.filter((e) => e.timestampSec === logSec);
      const strictlyAfterCheckouts = checkouts.filter((e) => e.timestampSec > logSec);
      const latestSameSecProvenAfter =
        latestCheckout !== undefined &&
        headMs !== null &&
        Math.floor(headMs / 1000) >= latestCheckout.timestampSec &&
        logMs > headMs;
      if (
        strictlyAfterCheckouts.length === 0 &&
        sameSecCheckouts.length > 1 &&
        !latestSameSecProvenAfter
      ) {
        return {
          branch: "unknown",
          currentHead,
          branchAttribution: "historical_mismatch",
          mismatchedWithHead: true,
          headMtimeMs,
        };
      }
      let firstCheckoutAtOrAfterLog: ParsedCheckoutReflogEntry | null = null;
      for (let i = 0; i < checkouts.length; i += 1) {
        const entry = checkouts[i];
        if (!entry) continue;
        const isLast = i === checkouts.length - 1;
        const strictlyAfterSec = entry.timestampSec > logSec;
        const sameSecNotProvenAfter =
          entry.timestampSec === logSec && !(isLast && latestSameSecProvenAfter);
        if (strictlyAfterSec || sameSecNotProvenAfter) {
          firstCheckoutAtOrAfterLog = entry;
          break;
        }
      }
      if (firstCheckoutAtOrAfterLog) {
        const prevBranch = validCheckoutBranch(firstCheckoutAtOrAfterLog.checkoutFrom);
        if (prevBranch) {
          return {
            branch: prevBranch,
            currentHead,
            branchAttribution: "git_reflog",
            mismatchedWithHead: currentHead !== "-" && prevBranch !== currentHead,
            headMtimeMs,
          };
        }
        return {
          branch: "unknown",
          currentHead,
          branchAttribution: "historical_mismatch",
          mismatchedWithHead: true,
          headMtimeMs,
        };
      }
    }
    if (
      headMs !== null &&
      logMs <= headMs &&
      (!headMtimeInFutureOfClock || observedSwitched || headFileTouchedSinceWatch)
    ) {
      return {
        branch: "unknown",
        currentHead,
        branchAttribution: "historical_mismatch",
        mismatchedWithHead: true,
        headMtimeMs,
      };
    }
    if (options.whileOff && observedSwitched) {
      const hasReflog = await isFile(join(repoRoot.gitDir, "logs", "HEAD"));
      if (!hasReflog) {
        return {
          branch: "unknown",
          currentHead,
          branchAttribution: "historical_mismatch",
          mismatchedWithHead: true,
          headMtimeMs,
        };
      }
    }
    return {
      branch: currentHead,
      currentHead,
      branchAttribution: "current_head",
      mismatchedWithHead: false,
      headMtimeMs,
    };
  }

  return {
    branch: currentHead === "-" ? "-" : "unknown",
    currentHead,
    branchAttribution: "unknown",
    mismatchedWithHead: false,
    headMtimeMs,
  };
}
